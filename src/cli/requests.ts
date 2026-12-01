// Program-facing commands named by caller-chosen request ids — `run|send|stop --request <id>` and `describe`.
// Exit codes: 0 decided (applied/created), 1 rejected or invalid, 3 request-conflict (the id names other content),
// 75 not decided within --wait-ms (retry with the same id and content: safe).
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { findJournalEntry, readJournalFold, readJournalSnapshot, type JournalFold } from "../kernel/journal.ts";
import { isResolution, lifecycleResolution } from "../kernel/lifecycle.ts";
import { journalPath, orchLedger, pinnedDir } from "../paths.ts";
import { batchConflict, batchDigest, findRequest, manyIds, namesMany, REQUEST_ID, requestId, requestRid, RequestsBusy, SESSION_ID, specDigest, type Identified } from "../requests.ts";
import { NOTIFY_SINCE, WAKE_SINCE, HOLD_ENTRY_TYPES, commandLine, commandSendRefusal, isCommandTarget, heldIn, isLive, orchestratorTooOld, slotsView, workflowSnapshot, writerWaits, writerWaitLine, WRITER_WAIT_HINT, exactLine, type CallSnapshot, type ExactReport } from "../orchestrator/snapshot.ts";
import { leaseCalls, leaseState, callAddress } from "../platform/lease.ts";
import { BATCH, checkAgents, followUpReceipt, outcomeLine, request, sendReceipt } from "../agent/main/tool.ts";
import { discoverAgents } from "../compat/agents.ts";
import { findSessionFile } from "../compat/pi-session.ts";
import { JT, askFields, askText, type StructuredAskFields, type CallResult, type Entry, type Request, type RunBody } from "../types.ts";
import { startOrchestrator, submitIdentified } from "./control.ts";
import { FENCE_LEDGER_TYPES, endedExecs, fenceReason } from "../events/fence.ts";
import { parseLabels } from "../events/labels.ts";
import { foldWaits, leaseWaits, waitsOf } from "../events/waiting.ts";
import type { WaitReason } from "../events/types.ts";
import { awaitingRuns, wakeStatus, type AwaitingRun, type WakeStatus } from "../orchestrator/reader-ledger.ts";
import { LEDGER_ENTRY_TYPES, emptyLedger, foldLedger } from "../orchestrator/ledger.ts";

export const EXIT = { ok: 0, rejected: 1, conflict: 3, pending: 75 } as const;
export interface Context { home: string; env: NodeJS.ProcessEnv; write: (line: string) => void; starter?: typeof startOrchestrator; waitMs?: number; cwd?: string; stdin?: () => Promise<string> }
type Flags = Record<string, string | true>;
type Sent = Extract<Identified, { sent: boolean }>;

/** Strict `--name value` / `--flag` parsing; unknown or repeated options are errors, except those given in `repeated`
 *  (every value is kept, in order, in `lists`). */
function flags(args: string[], spec: Record<string, "value" | "flag">, repeated: string[] = []): { values: Flags; positionals: string[]; lists: Record<string, string[]> } {
  const values: Flags = {}, positionals: string[] = [], lists: Record<string, string[]> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) { positionals.push(arg); continue; }
    const name = arg.slice(2), kind = spec[name];
    if (kind === "value" && repeated.includes(name) && args[i + 1] !== undefined) { (lists[name] ??= []).push(args[++i]!); values[name] = args[i]!; continue; }
    if (!kind || Object.hasOwn(values, name)) throw new Error(`Unknown or repeated option ${arg}`);
    if (kind === "flag") { values[name] = true; continue; }
    const value = args[++i];
    if (value === undefined) throw new Error(`${arg} needs a value`);
    values[name] = value;
  }
  return { values, positionals, lists };
}
const text = (values: Flags, name: string): string | undefined => typeof values[name] === "string" ? values[name] as string : undefined;
function waitMs(values: Flags, ctx: Context): number {
  const raw = text(values, "wait-ms");
  if (raw !== undefined && !/^\d+$/.test(raw)) throw new Error("--wait-ms needs a non-negative integer");
  return raw !== undefined ? Number(raw) : ctx.waitMs ?? 60_000;
}
function ledger(home: string, needles: readonly string[]): Entry[] {
  return readJournalFold(orchLedger(home), undefined, () => [] as Entry[], (entries, entry) => { entries.push(entry); }, { needles })?.state ?? [];
}
// Shared state consulted by describe's waits/holds/fence readers; workflow/request facts also match their identity.
export const descriptionNeedles = [...new Set(['pruned', ...HOLD_ENTRY_TYPES, ...LEDGER_ENTRY_TYPES, ...FENCE_LEDGER_TYPES])]
  .map(type => `"type":${JSON.stringify(type)}`);
function decision(entries: readonly Entry[], rid: string) {
  return lifecycleResolution(entries, rid);
}
const createdBy = (entries: readonly Entry[], rid: string) => entries.find(e => e.type === JT.created && e.rid === rid);
async function stdin(): Promise<string> { const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(chunk as Buffer); return Buffer.concat(chunks).toString("utf8"); }

// ---------------------------------------------------------------------------------------------------------------------
// describe: read-only from the journals; never starts the orchestrator.
// ---------------------------------------------------------------------------------------------------------------------
export type DescribeState = "absent" | "pending" | "rejected" | "running" | "asking" | "sealed" | "pruned" | "applied";
export interface DescribedCall {
  key: string; gen: number; phase: CallSnapshot["phase"]; agent: string; model?: string;
  sealedAt?: number;
  /** A command call (no agent or model): its command on one line (clipped), its attempt (1, or 2 for the rerun), the
   *  pid and time since its start while it runs, and its log (`<attempt dir>/output.log`). */
  command?: string; attempt?: number; pid?: number; elapsed?: string; log?: string;
  awaiting?: AwaitingRun[];
  endedAtSeal?: { pid: number; command: string }[];
  endedAtSealMore?: number;
  status?: CallResult["status"]; ok?: boolean; error?: string; output?: string; data?: unknown;
  /** EX6: the exactness of the call and the usage of its provider requests. */
  exact?: ExactReport;
  /** Unsealed calls: why they wait — writer lock, resource lease, the provider's slot use and exhaustion (as `status`);
   *  `reason` (WAIT_REASONS precedence), its status line `detail` and `since` (ms) when the call does not move. */
  waiting?: { writerWait?: { root: string; holder: string }; lease?: string; slot?: string; exhausted?: string; hibernated?: true; reason?: WaitReason; detail?: string; since?: number };
}
export interface Description {
  state: DescribeState; request?: string; kind?: string; wid?: string; spec_digest?: string; reason?: string;
  /** The run's labels. */
  labels?: Record<string, string>;
  status?: string; error?: string; pruned?: { status?: string; endedAt?: number };
  wake?: WakeStatus;
  calls?: DescribedCall[];
  questions?: (StructuredAskFields & { qid?: string; rev: number; to: string; call?: string; text: string })[];
  attention?: { id: string; rev: number; kind: string; call?: string; text: string }[];
  lastFence?: { at: number; exec: string; reason: "restart-force" | "orchestrator-crash" | "process-died" };
}
/** The state of a request id (`{request}`) or a workflow (`{wid}`), with full texts (no clipping). */
export async function describe(home: string, key: { request: string } | { wid: string }, now = Date.now()): Promise<Description> {
  if ("wid" in key) return describeWorkflow(home, key.wid, ledger(home, [...descriptionNeedles, JSON.stringify(key.wid)]), now);
  const rid = requestRid(key.request), entries = ledger(home, [JSON.stringify(rid)]);
  // A committed admitted envelope is immutable; reuse the same read when it already contains it.
  const admitted = entries.find(e => e.type === 'request' && (e.request as Request).rid === rid);
  const found = admitted ? { request: admitted.request as Request, admitted: true } : await findRequest(home, rid);
  if (!found) return { state: "absent", request: key.request };
  const head = { request: key.request, kind: found.request.kind, spec_digest: specDigest(found.request), ...labelsOf(found.request) };
  const decided = decision(entries, rid), created = createdBy(entries, rid);
  if (found.request.kind === "run" && created) {
    const wid = String(created.wid), workflowEntries = ledger(home, [...descriptionNeedles, JSON.stringify(wid)]);
    return { ...describeWorkflow(home, wid, workflowEntries, now), ...head };
  }
  if (decided?.type === "rejected") return { state: "rejected", ...head, reason: String(decided.reason) };
  // A send or stop has no workflow of its own: its decision is the outcome.
  if (decided && found.request.kind !== "run") return { state: "applied", ...head };
  return { state: "pending", ...head, ...(wakeStatus(home, found.request) ? { wake: wakeStatus(home, found.request) } : {}) };
}
/** `{labels}` of a run request that has any. */
function labelsOf(request: Request | undefined): { labels?: Record<string, string> } {
  const labels = request?.kind === "run" ? (request.body as RunBody | undefined)?.labels : undefined;
  return labels && typeof labels === "object" && Object.keys(labels).length ? { labels } : {};
}
/** The admitted run request that created `wid` (the ledger keeps it after a prune). */
function runOf(home: string, entries: readonly Entry[], wid: string): { created?: Entry; run?: Request } {
  const created = entries.find(e => e.type === JT.created && e.wid === wid);
  const rid = created?.rid;
  const run = created ? findJournalEntry(orchLedger(home), e => e.type === "request" && (e.request as Request).rid === rid,
    { needles: [JSON.stringify(rid)] })?.request as Request | undefined : undefined;
  return { created, run };
}
/** The pinned agents of a workflow revision, read once on demand (the waiting check needs the model of a call that names none). */
function pinnedAgentModel(home: string, wid: string, rev: number): (agent: string) => string | undefined {
  let agents: { name?: string; model?: string }[] | undefined;
  return name => {
    if (!agents) { try { agents = JSON.parse(readFileSync(join(pinnedDir(home, wid), rev === 1 ? "" : `r${rev}`, "agents.json"), "utf8")); } catch { agents = []; } }
    return Array.isArray(agents) ? agents.find(a => a?.name === name)?.model : undefined;
  };
}
function describeWorkflow(home: string, wid: string, entries: readonly Entry[], now: number): Description {
  const pruned = entries.find(e => e.type === "pruned" && e.wid === wid);
  if (pruned) return { state: "pruned", wid, pruned: { ...(pruned.status !== undefined ? { status: String(pruned.status) } : {}), endedAt: Number(pruned.endedAt) },
    ...(typeof pruned.request === "string" ? { request: pruned.request } : {}), ...(typeof pruned.spec_digest === "string" ? { spec_digest: pruned.spec_digest } : {}), ...labelsOf(runOf(home, entries, wid).run), ...(pruned.wake ? { wake: pruned.wake as WakeStatus } : {}) };
  if (!/^[^/\\\0]+$/.test(wid) || wid === "." || wid === ".." || !existsSync(journalPath(home, wid))) return { state: "absent", wid };
  // The snapshot and the journal the wait fold reads must be the same bytes (a writer-wait appended between the two reads
  // would give a reason without its writerWait): read again until the journal did not move around the snapshot.
  let journal = readJournalSnapshot(journalPath(home, wid)) as Entry[], wf = workflowSnapshot(home, wid);
  for (let i = 0, again = readJournalSnapshot(journalPath(home, wid)) as Entry[]; again !== journal && i < 5; i++, again = readJournalSnapshot(journalPath(home, wid)) as Entry[]) {
    journal = again; wf = workflowSnapshot(home, wid);
  }
  const { created, run } = runOf(home, entries, wid), id = created ? requestId(String(created.rid)) : undefined;
  const admitted = id ? run : undefined;
  const lstate = leaseState(home), slots = slotsView(home, now), leases = leaseCalls(lstate, now);
  // The same fold and decision the orchestrator's collector uses, from the disk snapshots.
  const origins = new Map<string, string>();
  for (const e of entries) if (e.type === JT.created && typeof e.origin === "string" && e.origin) origins.set(String(e.wid), e.origin);
  const waits = waitsOf(foldWaits(wid, journal), { now, ledger: foldLedger(emptyLedger(), entries), held: heldIn(entries), origins, leases: leaseWaits(lstate, now) }, pinnedAgentModel(home, wid, wf.rev));
  const line = (lines: string[] | undefined, model?: string) => { const provider = model?.split("/")[0]; return provider ? lines?.find(l => l.startsWith(`${provider} `)) : undefined; };
  const latest = [...new Map(wf.calls.map(c => [c.key, c] as const)).values()];
  const calls = latest.map((c): DescribedCall => {
    const r = c.result, waiting = r ? undefined : {
      ...(c.writerWait ? { writerWait: c.writerWait } : {}), ...(leases.get(c.callId) ? { lease: leases.get(c.callId) } : {}),
      ...(line(slots.slots, c.model) ? { slot: line(slots.slots, c.model) } : {}), ...(line(slots.exhausted, c.model) ? { exhausted: line(slots.exhausted, c.model) } : {}),
      ...(c.hibernated ? { hibernated: true as const } : {}), ...waits.get(c.callId) };
    const run = c.command !== undefined ? c.commandRun : undefined, live = !r && run !== undefined;
    const awaiting = awaitingRuns(home, wid, c.key, wf.rev);
    return { key: c.key, gen: c.gen, phase: c.phase, agent: c.agent, ...(c.phase === 'sealed' && c.endedAt !== undefined ? { sealedAt: c.endedAt } : {}), ...(awaiting ? { awaiting } : {}),
      ...(c.endedAtSeal ? { endedAtSeal: c.endedAtSeal } : {}), ...(c.endedAtSealMore ? { endedAtSealMore: c.endedAtSealMore } : {}), ...(c.model ? { model: c.model } : {}),
      ...(c.command !== undefined ? { command: commandLine(c.command, 200) } : {}), ...(run?.attempt !== undefined ? { attempt: run.attempt } : {}),
      ...(live && run.pid !== undefined ? { pid: run.pid } : {}), ...(live && c.startedAt !== undefined ? { elapsed: commandAge(now - c.startedAt) } : {}),
      ...(run?.log ? { log: run.log } : {}),
      ...(r ? { status: r.status, ok: r.ok, ...(r.error ? { error: r.error } : {}), output: r.output, ...(r.data !== undefined ? { data: r.data } : {}) } : {}),
      ...(c.exact ? { exact: c.exact } : {}),
      ...(waiting && Object.keys(waiting).length ? { waiting } : {}) };
  });
  const keyOf = (call?: string) => call?.replace(/^[^/]*\//, "").replace(/@\d+$/, "");
  const questions = wf.attention.filter(a => a.kind === "question").map(a => ({ ...(a.qid ? { qid: a.qid } : {}), rev: a.rev, to: `${wid}/${keyOf(a.call)}`, ...(a.call ? { call: a.call } : {}), text: a.text, ...askFields(a) }));
  const attention = wf.attention.filter(a => a.kind !== "question").map(a => ({ id: a.id, rev: a.rev, kind: a.kind, ...(a.call ? { call: a.call } : {}), text: a.text }));
  const state: DescribeState = questions.length ? "asking" : isLive(wf) || wf.status === "parked" ? "running" : "sealed";
  const fence = lastFence(journal, entries);
  return { state, wid, ...(id ? { request: id } : {}), ...(admitted ? { spec_digest: specDigest(admitted) } : {}), ...labelsOf(run), status: wf.status, ...(wf.error ? { error: wf.error } : {}),
    ...(wakeStatus(home, run, wid) ? { wake: wakeStatus(home, run, wid) } : {}), calls, ...(questions.length ? { questions } : {}), ...(attention.length ? { attention } : {}), ...(fence ? { lastFence: fence } : {}) };
}
/** Best effort: why the latest fence that interrupted work happened. The per-execution classification and the
 *  reason are shared with the event log's `fenced` events (src/events/fence.ts). */
export function lastFence(journal: readonly Entry[], orch: readonly Entry[]): Description["lastFence"] {
  const ended = endedExecs(journal);
  const fence = journal.findLast(e => e.type === JT.fenced && !ended.has(String(e.exec)));
  return fence ? { at: Number(fence.ts), exec: String(fence.exec), reason: fenceReason(journal, orch, fence) } : undefined;
}
/** A running command call's age: "42s", "3m05s", "1h02m". */
function commandAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
}
export function renderDescription(d: Description): string {
  const lines = [`${d.request ?? d.wid}: ${d.state}${d.reason ? ` (${d.reason})` : ""}${d.wid && d.request ? ` — ${d.wid}` : ""}${d.status && d.state !== d.status ? ` · ${d.status}` : ""}`];
  if (d.labels) lines.push(`  labels: ${Object.entries(d.labels).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  if (d.pruned) lines.push(`  pruned: ${d.pruned.status ?? "?"} at ${new Date(d.pruned.endedAt ?? 0).toISOString()}`);
  if (d.wake) lines.push(`  wake: ${d.wake.to} ${d.wake.state}${d.wake.rev ? ` rev ${d.wake.rev}` : ''}${d.wake.generation ? ` generation ${d.wake.generation}` : ''}${d.wake.reason ? ` (${d.wake.reason})` : ''}`);
  if (d.error) lines.push(`  error: ${d.error}`);
  for (const c of d.calls ?? []) {
    const facts = [c.pid !== undefined ? `pid ${c.pid}` : "", c.attempt !== undefined ? `attempt ${c.attempt}` : "", c.elapsed ?? ""].filter(Boolean).join(", ");
    lines.push(c.command !== undefined
      ? `  ${c.key}@${c.gen} command ${c.phase}${c.status ? ` ${c.status}` : ""}${facts ? ` (${facts})` : ""}${c.error ? ` — ${c.error}` : ""}`
      : `  ${c.key}@${c.gen} ${c.agent} ${c.phase}${c.status ? ` ${c.status}` : ""}${c.model ? ` (${c.model})` : ""}${c.error ? ` — ${c.error}` : ""}`);
    if (c.command !== undefined) lines.push(`    command: ${c.command}`, ...(c.log ? [`    log: ${c.log}`] : []));
    if (c.exact) lines.push(`    ${exactLine(c.exact)}`);
    if (c.awaiting) for (const run of c.awaiting) lines.push(`    awaiting: ${run.request}${run.wid ? ` (${run.wid})` : ''} ${run.state}`);
    if (c.endedAtSeal) lines.push(`    ended at seal: ${JSON.stringify(c.endedAtSeal)}${c.endedAtSealMore ? ` (${c.endedAtSealMore} more)` : ''}`);
    if (c.waiting) lines.push(`    waiting: ${JSON.stringify(c.waiting)}`);
    if (c.data !== undefined) lines.push(`    data: ${JSON.stringify(c.data)}`);
    if (c.output) lines.push(...c.output.split("\n").map(l => `    | ${l}`));
  }
  for (const q of d.questions ?? []) lines.push(`  question ${q.to} qid=${q.qid} rev=${q.rev}:`, ...askText(q, q.text).split("\n").map(l => `    ${l}`));
  for (const a of d.attention ?? []) lines.push(`  ${a.kind}${a.call ? ` ${a.call}` : ""}: ${a.text}`);
  if (d.lastFence) lines.push(`  last fence: ${d.lastFence.exec} ${d.lastFence.reason} at ${new Date(d.lastFence.at).toISOString()}`);
  return lines.join("\n");
}
export async function describeCommand(args: string[], ctx: Context): Promise<number> {
  const { values, positionals } = flags(args, { key: "value", json: "flag" });
  const key = text(values, "key");
  if ((key === undefined) === (positionals.length !== 1) || positionals.length > 1) throw new Error("describe needs --key <request id> or a workflow id");
  const d = await describe(ctx.home, key !== undefined ? { request: key } : { wid: positionals[0]! });
  ctx.write(values.json ? JSON.stringify(d, null, 2) : renderDescription(d));
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// run / send / stop --request
// ---------------------------------------------------------------------------------------------------------------------
type Outcome = { type: "applied"; wid?: string } | { type: "rejected"; reason: string };
type OutcomeState = { created?: string; decided?: Outcome };
type OutcomePoll = { journal?: JournalFold<OutcomeState> };
/** Wait (bounded) for the request's decision: a run's `created` wid, or the lifecycle resolution. A command can carry
 *  its position across the pre-submit check and the wait; each call still stats and reads fresh appended bytes. */
async function outcome(home: string, rid: string, run: boolean, timeoutMs: number, poll: OutcomePoll = {}): Promise<Outcome | undefined> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    poll.journal = readJournalFold<OutcomeState>(orchLedger(home), poll.journal, () => ({}), (state, entry) => {
      if (entry.rid !== rid) return;
      if (run && entry.type === JT.created && state.created === undefined) state.created = String(entry.wid);
      if (!state.decided && isResolution(entry)) state.decided = entry.type === "rejected" ? { type: "rejected", reason: String(entry.reason) } : { type: "applied" };
    }, { needles: [JSON.stringify(rid)] });
    const state = poll.journal?.state;
    if (state?.created !== undefined) return { type: "applied", wid: state.created };
    if (state?.decided?.type === "rejected") return state.decided;
    if (state?.decided && !run) return { type: "applied" };
    if (performance.now() >= deadline) return undefined;
    await delay(Math.min(100, Math.max(0, deadline - performance.now())));
  }
}
async function conflict(ctx: Context, id: string, original: string, json: boolean): Promise<number> {
  const d = await describe(ctx.home, { request: id });
  const reply = { request: id, error: "request-conflict", ...(d.wid ? { wid: d.wid } : {}), spec_digest: original, state: d.state };
  ctx.write(json ? JSON.stringify(reply) : `${id}: request-conflict - this id names other content (${d.state}${d.wid ? `, ${d.wid}` : ""}); retry with the stored spec bytes or use a new id`);
  return EXIT.conflict;
}
function pending(ctx: Context, id: string, json: boolean, why = ""): number {
  ctx.write(json ? JSON.stringify({ request: id, pending: true, ...(why ? { reason: why } : {}) }) : `${id}: submitted; not decided yet${why ? ` (${why})` : ""} — retry with the same id (safe)`);
  return EXIT.pending;
}
/** Submit, then wait; a decision whose admitted envelope has other content (another sender won the id) is a conflict. */
async function submitAndWait(ctx: Context, seen: Seen, id: string, kind: "run" | "send" | "stop", body: unknown, cond: Request["cond"], wait: number, json: boolean):
  Promise<{ code: number } | { sent: Sent; outcome: Outcome; earlier: boolean }> {
  // `created` is false only when the id was already decided before this invocation submitted (decisions are
  // monotonic); racing first attempts may all report created — the wid is what identifies the run.
  const rid = requestRid(id), poll: OutcomePoll = {}, earlier = Boolean(await outcome(ctx.home, rid, kind === "run", 0, poll));
  let sent: Identified;
  try { sent = await submitIdentified(ctx.home, rid, kind, body, cond, ctx.env, ctx.starter); seen.submitted = !("conflict" in sent); }
  catch (error) {
    // Exit 1 means decided (rejected) or a usage error. A busy lock submitted nothing, and a failure after the envelope
    // was recorded (starting the orchestrator, say) leaves it submitted: both are "not decided yet — retry the same id".
    const recorded = await findRequest(ctx.home, rid).catch(() => undefined);
    if (error instanceof RequestsBusy || recorded && specDigest(recorded.request) === specDigest({ kind, body, cond }))
      return { code: pending(ctx, id, json, error instanceof RequestsBusy ? "busy" : `submitted, then: ${(error as Error).message ?? String(error)}`) };
    throw error;
  }
  if ("conflict" in sent) return { code: await conflict(ctx, id, sent.digest, json) };
  const result = await outcome(ctx.home, rid, kind === "run", wait, poll);
  if (!result) return { code: pending(ctx, id, json) };
  const admitted = (await findRequest(ctx.home, rid))?.request;
  if (admitted && specDigest(admitted) !== sent.digest) return { code: await conflict(ctx, id, specDigest(admitted), json) };
  return { sent, outcome: result, earlier };
}
type Seen = { id?: string; json?: boolean; digest?: string; submitted?: boolean };
/** A failure once this invocation submitted, or once the id is found recorded with this content, is "not decided
 *  yet" (75), never a refusal. Otherwise, with --json, a request refused before submission (a usage error, an invalid
 *  spec, an unknown agent, no open question) answers `{request, applied:false, reason, spec_digest?}` with exit 1;
 *  spec_digest is present once the content was complete enough to hash. This invocation submitted nothing. */
async function refusable(args: string[], ctx: Context, run: (args: string[], ctx: Context, seen: Seen) => Promise<number>): Promise<number> {
  const seen: Seen = {};
  try { return await run(args, ctx, seen); }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error), json = seen.json ?? args.includes("--json");
    const recorded = !seen.submitted && seen.id && seen.digest && REQUEST_ID.test(seen.id) ? await findRequest(ctx.home, requestRid(seen.id)).catch(() => undefined) : undefined;
    if (seen.id && (seen.submitted || recorded && specDigest(recorded.request) === seen.digest)) return pending(ctx, seen.id, json, `submitted, then: ${reason}`);
    if (!json) throw error;
    const at = args.indexOf("--request"), id = seen.id ?? (at >= 0 && at + 1 < args.length ? args[at + 1] : undefined);
    ctx.write(JSON.stringify({ request: id ?? null, applied: false, reason, ...(seen.digest ? { spec_digest: seen.digest } : {}) }));
    return EXIT.rejected;
  }
}
const forks = (spec: Record<string, unknown>) => [spec, ...["tasks", "chain"].flatMap(k => Array.isArray(spec[k]) ? spec[k] as unknown[] : [])]
  .some(s => s && typeof s === "object" && (s as { context?: unknown }).context === "fork");
/** EX2: a spec that asks for the exact context (in the run itself or in one of its steps). */
const exacts = (spec: Record<string, unknown>) => [spec, ...["tasks", "chain"].flatMap(k => Array.isArray(spec[k]) ? spec[k] as unknown[] : [])]
  .some(s => s && typeof s === "object" && (s as { context?: unknown }).context === "exact");

/** The pi session a CLI run is shown in: --session, else $DSA_SESSION (exported by a pi session to what it starts)
 *  unless this process runs inside a subagent call. An unusable inherited value is ignored; a bad flag is an error. */
export function runSession(flag: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (flag !== undefined) {
    if (!SESSION_ID.test(flag)) throw new Error("--session must be a pi session id ([A-Za-z0-9._:-], at most 128 characters)");
    return flag;
  }
  const inherited = env.DSA_CALL || env.DSA_EXEC ? undefined : env.DSA_SESSION;
  return inherited && SESSION_ID.test(inherited) ? inherited : undefined;
}
/** `run --request <id> --spec <file|-> [--session <id>] [--cwd <dir>] [--json] [--wait-ms <n>]`. The spec is the `subagents` run
 *  form ({agent,task,…}, {command,…} or {tasks|chain:[…],…}); it is validated by the tool's own normalizer and agent check. */
export const runCommand = (args: string[], ctx: Context): Promise<number> => refusable(args, ctx, runRequest);
async function runRequest(args: string[], ctx: Context, seen: Seen): Promise<number> {
  const dash = args.indexOf("--"), argv = dash < 0 ? undefined : args.slice(dash + 1);
  const { values, positionals } = flags(dash < 0 ? args : args.slice(0, dash), { request: "value", spec: "value", wake: "value", "timeout-ms": "value", name: "value", cwd: "value", labels: "value", session: "value", "origin-session": "value", json: "flag", "wait-ms": "value" });
  const id = text(values, "request"), file = text(values, "spec"), json = values.json === true, wait = waitMs(values, ctx);
  seen.id = id; seen.json = json;
  if (file !== undefined && argv !== undefined) throw new Error("--spec and -- are mutually exclusive");
  if (argv === undefined && (values["timeout-ms"] !== undefined || values.name !== undefined)) throw new Error("--timeout-ms and --name require -- <program> [args…]");
  if (!id || (file === undefined && argv === undefined) || positionals.length || (argv !== undefined && !argv[0])) throw new Error("usage: run --request <id> [--wake caller] (--spec <file|-> | -- <program> [args…])");
  const wake = text(values, "wake");
  if (wake !== undefined && wake !== "caller") throw new Error("--wake takes exactly caller");
  if (wake && !ctx.env.DSA_CALL) throw new Error("--wake caller needs DSA_CALL: run it from inside a subagent call");
  if (wake && callAddress(ctx.env.DSA_CALL!) === ctx.env.DSA_CALL) throw new Error("--wake caller needs a valid DSA_CALL");
  const timeout = text(values, "timeout-ms");
  if (timeout !== undefined && (!/^[1-9]\d*$/.test(timeout) || !Number.isSafeInteger(Number(timeout)))) throw new Error("--timeout-ms needs a positive integer");
  requestRid(id);
  const raw = text(values, "labels"), labels = raw !== undefined ? parseLabels(raw) : undefined;
  let spec: Record<string, unknown>;
  if (argv !== undefined) spec = { command: argv, ...(timeout !== undefined ? { timeoutMs: Number(timeout) } : {}), ...(values.name !== undefined ? { name: text(values, "name") } : {}) };
  else {
    const bytes = file === "-" ? await (ctx.stdin ?? stdin)() : readFileSync(resolve(ctx.cwd ?? process.cwd(), file!), "utf8");
    try { spec = JSON.parse(bytes); } catch (error) { throw new Error(`--spec is not JSON: ${(error as Error).message}`); }
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("--spec must be a JSON object");
  if (spec.action !== undefined && spec.action !== "run") throw new Error("--spec describes a run; action must be absent or \"run\"");
  if (spec.request !== undefined) throw new Error("the request id is --request, not a spec field");
  if (spec.labels !== undefined) throw new Error("labels are given with --labels <json>, not in the spec");
  if (forks(spec)) throw new Error("context \"fork\" needs a pi session to fork; it is not available to run --request");
  // EX2: --origin-session names the pi session an exact run pins the capture of (and forks from, when it is rebuilt).
  const originSession = text(values, "origin-session");
  if (originSession !== undefined) {
    if (!SESSION_ID.test(originSession)) throw new Error("--origin-session must be a pi session id ([A-Za-z0-9._:-], at most 128 characters)");
    if (!exacts(spec)) throw new Error("--origin-session is only for context \"exact\" calls");
  }
  // RunBody.cwd = spec.cwd ?? --cwd ?? the current directory, absolute before the digest.
  const base = resolve(ctx.cwd ?? process.cwd(), text(values, "cwd") ?? "."), dir = typeof spec.cwd === "string" && spec.cwd ? resolve(base, spec.cwd) : base;
  const normalized = request({ ...spec, action: "run", ...(typeof spec.cwd === "string" && spec.cwd ? { cwd: dir } : {}), ...(labels ? { labels } : {}) }, dir);
  const body = normalized.body as RunBody;
  const session = runSession(text(values, "session"), ctx.env);
  if (session) body.session = session;
  if (originSession !== undefined) {
    const file = await findSessionFile(originSession, ctx.env);
    if (!file) throw new Error(`--origin-session: no pi session file for ${originSession}`);
    body.origin = { sessionFile: file, sessionId: originSession };
  }
  if (wake) { body.wake = { to: callAddress(ctx.env.DSA_CALL!) }; body.caller = ctx.env.DSA_CALL; }
  seen.digest = specDigest({ kind: "run", body });
  // An id already recorded is decided by that record: the same content gets its first outcome (the agents it named may
  // have changed since), other content is a request-conflict. Only a new id is checked here.
  const prior = (await findRequest(ctx.home, requestRid(id)))?.request;
  const old = wake && !prior ? orchestratorTooOld(ctx.home, 'run --wake', WAKE_SINCE) : undefined;
  if (old) throw new Error(old);
  if (!prior) checkAgents(body, () => discoverAgents(dir, { home: ctx.env.HOME || undefined, agentDir: ctx.env.PI_CODING_AGENT_DIR || undefined }).agents.map(a => a.name));
  const done = await submitAndWait(ctx, seen, id, "run", body, undefined, wait, json);
  if ("code" in done) return done.code;
  if (done.outcome.type === "rejected") {
    ctx.write(json ? JSON.stringify({ request: id, applied: false, reason: done.outcome.reason, spec_digest: done.sent.digest }) : `${id}: rejected ${done.outcome.reason}`);
    return EXIT.rejected;
  }
  // Calls already queued behind a worktree's writer lock are named at once (read once; nothing waits for them).
  const waits = writerWaits(ctx.home, done.outcome.wid!);
  const reply = { request: id, wid: done.outcome.wid!, created: !done.earlier, spec_digest: done.sent.digest, ...(waits.length ? { writerWait: waits, hint: WRITER_WAIT_HINT } : {}) };
  ctx.write(json ? JSON.stringify(reply) : [`${id} → ${reply.wid} (${reply.created ? "created" : "existing"})`,
    ...waits.map(w => `  writerWait: ${writerWaitLine(w)}`), ...(waits.length ? [`  hint: ${WRITER_WAIT_HINT}`] : [])].join("\n"));
  return EXIT.ok;
}
/** `<run-id>` or `<wid>` → wid when that run id created one; `pending` when the run is known but has no workflow yet. */
async function widOf(home: string, head: string): Promise<{ wid: string } | { pending: true }> {
  if (!REQUEST_ID.test(head)) return { wid: head };
  const rid = requestRid(head), created = createdBy(ledger(home, [JSON.stringify(rid)]), rid);
  if (created) return { wid: String(created.wid) };
  const found = await findRequest(home, rid);
  return found?.request.kind === "run" && decision(ledger(home, [JSON.stringify(rid)]), rid)?.type !== "rejected" ? { pending: true } : { wid: head };
}
/** `--to <run-id>[/<key>] | <wid>/<key>` (+ `--call <key>`) → `<wid>/<key>`; a run of one call implies its key. */
async function target(home: string, to: string, call: string | undefined, prior: Request | undefined): Promise<{ to: string } | { pending: true }> {
  const cut = to.indexOf("/"), head = cut < 0 ? to : to.slice(0, cut), key = cut < 0 ? call : to.slice(cut + 1);
  if (cut >= 0 && call !== undefined) throw new Error("give the call key in --to or --call, not both");
  const resolved = await widOf(home, head);
  if ("pending" in resolved) return resolved;
  if (key) return { to: `${resolved.wid}/${key}` };
  // A retry addresses what the original did (the workflow may have been pruned since).
  const before = (prior?.body as { to?: unknown } | undefined)?.to;
  if (typeof before === "string" && before.startsWith(`${resolved.wid}/`)) return { to: before };
  if (!existsSync(journalPath(home, resolved.wid))) return { to: resolved.wid };
  const keys = [...new Set(workflowSnapshot(home, resolved.wid).calls.map(c => c.key))];
  if (keys.length === 1) return { to: `${resolved.wid}/${keys[0]}` };
  throw new Error(`${to} has ${keys.length ? `calls ${keys.join(", ")}` : "no calls yet"}; name one with --call <key> or --to <wid>/<key>`);
}
const SEND_FLAGS = { request: "value", to: "value", call: "value", kind: "value", qid: "value", rev: "value", message: "value", model: "value", json: "flag", "wait-ms": "value" } as const;
const SEND_USAGE = "usage: send --request <id> --to <run-id|wid/key> [--to ...] --kind follow-up|answer|steer|notify|model [--qid <qid> --rev <n>] --message <text|@file> [--model <m>] [--json]";
/** `send --request <id> --to <...> --kind follow-up|answer|steer|notify|model [--qid <qid> --rev <n>] --message <text|@file> [--model <m>]`.
 *  A repeated --to sends one request per call (see sendMany). */
export const sendCommand = (args: string[], ctx: Context): Promise<number> => {
  const at = args.flatMap((a, i) => a === "--to" ? [i] : []);
  return at.length > 1 ? sendMany(args, at, ctx) : refusable(args, ctx, sendRequest);
};
/** A send to several calls (repeated --to): one request per target, `<id>:1` ... `<id>:n` in the order given, each decided
 *  on its own; one line (or, with --json, one entry of `targets`) per target. Exit 3 when the id or one target's id names
 *  other content, else 75 when one is not decided yet, else 1 when one was rejected, else 0. */
async function sendMany(args: string[], at: number[], ctx: Context): Promise<number> {
  const json = args.includes("--json");
  let id: string, targets: string[], ids: string[];
  try {
    const parsed = flags(args, SEND_FLAGS, ["to"]);
    if (text(parsed.values, "kind") === "answer") throw new Error("answer goes to one call: give a single --to");
    if (!text(parsed.values, "request") || parsed.positionals.length) throw new Error(SEND_USAGE);
    id = text(parsed.values, "request")!; targets = parsed.lists.to!; ids = manyIds(id, targets.length);
  } catch (error) {
    if (!json) throw error;
    const at = args.indexOf("--request");
    ctx.write(JSON.stringify({ request: at >= 0 && at + 1 < args.length ? args[at + 1] : null, applied: false, reason: (error as Error).message }));
    return EXIT.rejected;
  }
  const batch = batchDigest(targets);
  if (await batchConflict(ctx.home, id, batch)) {
    ctx.write(json ? JSON.stringify({ request: id, error: "request-conflict" }) : `${id}: request-conflict - this id names other content (another message or list of calls); retry with the same targets or use a new id`);
    return EXIT.conflict;
  }
  const rest = args.filter((_, i) => !at.includes(i) && !at.includes(i - 1));
  const request = rest.indexOf("--request");
  const results = await Promise.all(targets.map(async (to, i) => {
    const lines: string[] = [], own = [...rest.slice(0, request + 1), ids[i]!, ...rest.slice(request + 2), "--to", to, ...(json ? [] : ["--json"])];
    let code: number;
    try { code = await refusable(own, { ...ctx, write: line => lines.push(line) }, (a, c, seen) => sendRequest(a, c, seen, batch)); }
    catch (error) { return { code: EXIT.rejected as number, reply: { request: ids[i], applied: false, reason: (error as Error).message } as Record<string, unknown>, to }; }
    let reply: Record<string, unknown>;
    try { reply = JSON.parse(lines.join("")); } catch { reply = { request: ids[i], output: lines.join("\n") }; }
    return { code, reply, to };
  }));
  const codes = results.map(r => r.code);
  const code = codes.includes(EXIT.conflict) ? EXIT.conflict : codes.includes(EXIT.pending) ? EXIT.pending : codes.some(c => c !== EXIT.ok) ? EXIT.rejected : EXIT.ok;
  if (json) ctx.write(JSON.stringify({ request: id, targets: results.map(r => ({ to: r.to, ...r.reply })) }));
  else for (const r of results) ctx.write(`${r.to}: ${r.reply.error === "request-conflict" ? "request-conflict" : r.reply.pending ? `submitted, not decided yet${r.reply.reason ? ` (${String(r.reply.reason)})` : ""}` : outcomeLine(r.reply)} [${String(r.reply.request)}]`);
  return code;
}
async function sendRequest(args: string[], ctx: Context, seen: Seen, batch?: string): Promise<number> {
  const { values, positionals } = flags(args, SEND_FLAGS);
  const id = text(values, "request"), to = text(values, "to"), kind = text(values, "kind"), json = values.json === true, wait = waitMs(values, ctx);
  seen.id = id; seen.json = json;
  if (!id || !to || !kind || positionals.length) throw new Error(SEND_USAGE);
  const related = [`${id}:1`, to.split('/')[0]!].filter(value => REQUEST_ID.test(value)).map(requestRid);
  const rid = requestRid(id), prior = (await findRequest(ctx.home, rid, related))?.request;
  // A single send under an id that names a send to several calls (<id>:1 ...) is other content.
  if (!prior && await namesMany(ctx.home, id)) {
    ctx.write(json ? JSON.stringify({ request: id, error: "request-conflict" }) : `${id}: request-conflict - this id names a send to several calls; use a new id`);
    return EXIT.conflict;
  }
  const where = await target(ctx.home, to, text(values, "call"), prior);
  if ("pending" in where) return pending(ctx, id, json, `run ${to.split("/")[0]} has no workflow yet`);
  const raw = text(values, "message"), message = raw?.startsWith("@") ? readFileSync(resolve(ctx.cwd ?? process.cwd(), raw.slice(1)), "utf8") : raw;
  const rev = text(values, "rev");
  if (rev !== undefined && !/^\d+$/.test(rev)) throw new Error("--rev needs a positive integer");
  let qid = text(values, "qid"), revision = rev !== undefined ? Number(rev) : undefined;
  // R8: a command call has no questions: an answer is refused with the pinned reason, not "no open question".
  if (kind === "answer" && (qid === undefined || revision === undefined) && isCommandTarget(ctx.home, where.to)) throw new Error(commandSendRefusal("answer"));
  if (kind === "answer" && (qid === undefined || revision === undefined)) {
    // The open question of the target call (or, on a retry, the one the original answered) supplies qid/rev.
    const before = prior?.kind === "send" && (prior.body as { to?: string; kind?: string }).kind === "answer" && (prior.body as { to?: string }).to === where.to ? prior.cond : undefined;
    const [wid, key] = [where.to.slice(0, where.to.indexOf("/")), where.to.slice(where.to.indexOf("/") + 1)];
    const open = before ? [{ qid: before.qid, rev: before.rev }] : existsSync(journalPath(ctx.home, wid))
      ? workflowSnapshot(ctx.home, wid).attention.filter(a => a.kind === "question" && a.call?.replace(/^[^/]*\//, "").replace(/@\d+$/, "") === key && (qid === undefined || a.qid === qid)) : [];
    if (open.length !== 1) throw new Error(open.length ? `several questions are open on ${where.to}; give --qid and --rev` : `no open question on ${where.to}${qid ? ` with qid ${qid}` : ""}`);
    qid ??= open[0]!.qid; revision ??= open[0]!.rev;
  }
  const normalized = request({ action: "send", to: where.to, kind, ...(message !== undefined ? { message } : {}), ...(text(values, "model") !== undefined ? { model: text(values, "model") } : {}),
    ...(qid !== undefined ? { qid } : {}), ...(revision !== undefined ? { rev: revision } : {}), ...(batch !== undefined ? { [BATCH]: batch } : {}) }, ctx.cwd ?? process.cwd());
  seen.digest = specDigest({ kind: "send", body: normalized.body, cond: normalized.cond });
  // A retry of a recorded request gets its first outcome; a new notify is refused while an orchestrator too old for it runs.
  const old = kind === "notify" && !prior ? orchestratorTooOld(ctx.home, 'send kind "notify"', NOTIFY_SINCE) : undefined;
  if (old) throw new Error(old);
  // Inside a subagent the CLI names its call (provenance for `answered.by`; spec_digest ignores it).
  const body = ctx.env.DSA_CALL ? { ...normalized.body as object, caller: ctx.env.DSA_CALL } : normalized.body;
  const done = await submitAndWait(ctx, seen, id, "send", body, normalized.cond, wait, json);
  if ("code" in done) return done.code;
  return decided(ctx, id, done, json);
}
/** `stop --request <id> <run-id|wid|wid/key|callId>`. */
export const stopCommand = (args: string[], ctx: Context): Promise<number> => refusable(args, ctx, stopRequest);
async function stopRequest(args: string[], ctx: Context, seen: Seen): Promise<number> {
  const { values, positionals } = flags(args, { request: "value", json: "flag", "wait-ms": "value" });
  const id = text(values, "request"), json = values.json === true, wait = waitMs(values, ctx);
  seen.id = id; seen.json = json;
  if (!id || positionals.length !== 1) throw new Error("usage: stop --request <id> <run-id|wid|wid/key> [--json]");
  requestRid(id);
  const raw = positionals[0]!, cut = raw.indexOf("/"), head = cut < 0 ? raw : raw.slice(0, cut);
  const resolved = raw.includes("@") ? { wid: head } : await widOf(ctx.home, head);
  if ("pending" in resolved) return pending(ctx, id, json, `run ${head} has no workflow yet`);
  const normalized = request({ action: "stop", target: raw.includes("@") ? raw : `${resolved.wid}${raw.slice(head.length)}` }, ctx.cwd ?? process.cwd());
  seen.digest = specDigest({ kind: "stop", body: normalized.body });
  const done = await submitAndWait(ctx, seen, id, "stop", normalized.body, undefined, wait, json);
  if ("code" in done) return done.code;
  return decided(ctx, id, done, json);
}
function decided(ctx: Context, id: string, done: { sent: Sent; outcome: Outcome }, json: boolean): number {
  if (done.outcome.type === "rejected") {
    ctx.write(json ? JSON.stringify({ request: id, applied: false, reason: done.outcome.reason, spec_digest: done.sent.digest }) : `${id}: rejected ${done.outcome.reason}`);
    return EXIT.rejected;
  }
  // A follow-up opened a generation, or was queued into unfinished work (followUpReceipt).
  const followed = done.sent.request.kind === "send" ? followUpReceipt(ctx.home, done.sent.request.rid, done.sent.request.body) : {};
  const opened = followed.generation !== undefined ? followed : undefined;
  // A notify says how it went (steered, held-until-answer or noted); a model send which model and when it applies.
  const notified = done.sent.request.kind === "send" ? sendReceipt(ledger(ctx.home, [JSON.stringify(done.sent.request.rid)]), done.sent.request.rid) : {};
  const receipt = notified.delivery ? { delivery: notified.delivery, note: notified.note }
    : followed.delivery ? { delivery: followed.delivery, call: followed.call, note: followed.note } : {};
  const reply = { request: id, applied: true, ...(opened ? { generation: opened.generation, call: opened.call } : {}), ...receipt, spec_digest: done.sent.digest };
  ctx.write(json ? JSON.stringify(reply) : `${id}: applied${opened ? ` (follow-up generation ${reply.generation} of ${reply.call})` : ""}${receipt.delivery ? ` (${receipt.delivery}: ${receipt.note})` : ""}`);
  return EXIT.ok;
}
