// Private journal entries (A1): tracked{exec,pid,start,child?} (child:true identifies the direct pi process);
// loss{exec}; settled{exec};
// stop-intent{call}; forward{rid,rid2,dest,hash,envelope:{to,kind,body,cond?}};
// forward-delivered{rid,rid2,call,reason?}: the first observed child receipt of a forward (once per forward; reason when
// the child resolved it as rejected, e.g. withdrawn); forward-retired{rid,rid2,reason}: sealed/retired without a receipt (P27);
// an undelivered notify becomes a pending-note{rid,call,key,message} first (../notes.ts).
// observation{exec,event}; selected{exec,model}; switch-observed{exec,rid,pool}.
// P28 entries are documented in hibernate.ts; generation session publication in generation.ts.
// ended{exec,call,procs:[{pid,command}],more?}: agent fence SIGKILL targets other than its direct child (EX1/WK8).
// session-corrupt{call,line}: a malformed native session line was skipped (once per line, E4).
// spawn-env-failed{exec,call,command,error}: launching the child failed for a reason of the environment (ENOENT, EACCES:
// pi or its interpreter missing or not executable); the call stays queued and launches again after a backoff.
// Command calls (CallSpec.command) record no exec/tracked/fenced entries (nothing that handles agent executions picks them
// up): command-intent{call,id,n} before the spawn (id = command:<call>#<n> is the attempt and its process tag DSA_EXEC;
// n is 1, or 2 for the single rerun). The expensive part of a start -- on Windows the compilation of the job host, bounded
// and cancellable -- is staged *before* that intent (under the writer lock a writer call holds), so a crash, a stop or a
// retirement during it leaves no intent and nothing that can act: that cut is unambiguously prelaunch, and an interrupted
// compilation is never a failure of the attempt. An intent with no command-started is still ambiguous for a journal an
// earlier version wrote (its compilation ran after the intent) and recovery keeps treating it so; command-started{call,id,pid,start,dir,group?,uncertain?} follows the spawn (the wrapper's identity, the
// attempt directory, and on Windows {pid,start} of the job host that owns the attempt's kernel group; its ts starts the
// wall-clock timeout; `uncertain` means the start could not be confirmed -- the host was adopted with pid/start of the
// host itself, and only a scan that finds it gone may let another attempt start); command-spawn-failed{call,id,error}: the command could not
// start (it seals failed, never reruns); command-timeout{call,id}: the deadline passed, recorded before the process tree
// is ended (as stop-intent is for a stop), so a crash during that fence still seals timeout; command-withdrawn{call,id}:
// the intent was recorded but no process started (a retirement or the orchestrator's exit came first): a later start
// decides again, as if there were no intent.
// fence-failed{exec,error} is documented in sweep.ts. The orchestrator ledger owns hold/release{pool,slot,exec}
// and mem{available,admitted,exec} (every admission; a repeated refusal at most every 30 s per call). All transitions are serialized before publication.
import { mkdir, open, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CT, JT, askFields, attentionEntries, isCommandCall, isEntry, type CallResult, type Containment, type Entry, type JournalHandle, type ModelBody, type ProcInfo, type Request, type SendBody, type Spawned, type WithdrawBody } from "../../types.ts";
import { binDir, callDir, callInbox, callSession, journalPath, outboxRoot } from "../../paths.ts";
import { readJournalSnapshot, syncDirectory } from "../../kernel/journal.ts";
import { isWinSharingError } from "../../kernel/fsx.ts";
import { Outbox } from "../../kernel/mailbox.ts";
import { contentHash, fileId, forwardRid } from "../../kernel/ids.ts";
import { execTarget } from "../../platform/launch.ts";
import { capacity, seal } from "../../kernel/guards.ts";
import { buildPiArgs, DEFAULT_TOOLS } from "../../compat/pi-args.ts";
import { modelExcluded, parseModel, plainModel, resolveModel, sameModel, thinkingLevels, type Model, type Thinking } from "../../compat/model.ts";
import { buildCallResult } from "../../compat/result.ts";
import type { CallEffects, CallTicket, Executor, Ledgers, RouterConfig } from "../contract.ts";
import { queryRouter, reportRouterOutcome, type RouterDecision, type RouterQueryOptions, type RouterRequest } from "../router.ts";
import createEffects from "./effects/index.ts";
import { continueSession } from "./generation.ts";
import { fenceAgent } from "./ended.ts";
import { answerInFlight, boundAnswer, hibernation, openAsked, openQuestion, supersededByBinding } from "./hibernate.ts";
import { SessionFold, answerKey, digestOpenQuestion, supersededBy } from "./digest.ts";
import { exhaustedPatterns } from "../providers.ts";
import { exactDecision, modelConfigured, readPinnedCapture, type ExactReason } from "../exact.ts";
import { emptyLedger, foldLedger, holdings as holdingsOf, settingsOf } from "../ledger.ts";
import { heldOn, modelLimit, modelPool, slotsFull } from "../slots.ts";
import { evidence, fatalProviderError, quotaExhausted, refusedByProvider, forgetSession, readSessionState, receiptId, sessionModel, sessionThinking, type SessionEntry } from "./session.ts";
import { activeTotal } from "./time.ts";
import { callEntries, entriesOf, forwardsTo, trackedState, usageIds } from "./indexes.ts";
import { RECOVERED, RECOVERY_VERSION, completeCalls } from "./recovered.ts";
import { observeExecution } from "./observe.ts";
import { availableMemory } from "./memory.ts";
import { reached, sessionUsage, totalUsage, type Usage } from "./usage.ts";
import { indexSweep, seededSweep, recordFenceFailure, resolveFenceAttention, serialContainment, skipLostCandidate, sweepExecutions } from "./sweep.ts";
import { gateRetired } from "./effects/gate.ts";
import { worktreePath } from "./effects/prepare.ts";
import { checkKey, keyDir } from "./effects/worktree-path.ts";
import { WorktreeIndex, isWorktreeConflict, worktreeCalls, worktreeLabel, worktreePair, worktreeRoots, type WorktreeWrite } from "./worktree.ts";
import { failedModel, modelFailures, MODEL_RETRY_MS, parentPinned, spillCandidates } from "./pool.ts";
import { PENDING_NOTE, UNDELIVERED_FOLLOW_UP } from "../notes.ts";
import { COMMAND_LOG, exitMeaning, prepareCancelled, prepareCommand as stageCommand, readExitRecord, readTail, spawnCommand, type CommandPrep, type CommandSpawn, type SpawnedCommand } from "../../platform/command.ts";
import { captureStart } from "../../platform/proctable.ts";
import { IS_WINDOWS, sameCreation, scannedCommand } from "../../platform/windows.ts";
import { commandLine } from "../../platform/cmdline.ts";
import { checkLinuxScopeOom, kernelLimitsSatisfied, mergeLimits, probeKernelLimits, wrapLinuxScope } from "../../platform/limits.ts";
import { readJobLimitExceeded } from "../../platform/job.ts";
import { heldIn, ledgerIndex } from "../snapshot.ts";
import { COMMAND_INTENT, COMMAND_RESOURCE_LIMIT, COMMAND_SPAWN_FAILED, COMMAND_STARTED, COMMAND_TIMEOUT, COMMAND_WITHDRAWN, commandDirName, commandEnvironment, commandId, retiredCommandAttempts } from "./command.ts";
import { formatResourceViolation, ResourceMonitor, type TopProcess } from "./resources.ts";

type Envelope = Pick<Request, "to" | "kind" | "body" | "cond">;
type Active = { ticket: CallTicket; controller: AbortController; promise: Promise<CallResult>; wake: () => void; stopped: boolean; retired?: boolean; suspended?: boolean; commandStarting?: boolean; refused?: boolean;
  parking?: string; onPark: Set<() => void>; refusedAt?: number;
  /** Abort an in-flight external router query when config or call model pin changes. */
  abortRouter?: () => void;
  /** Restart: set while its execution's child runs (from the launch gate to the fence) or its gates run before the seal. */
  live?: { exec: string; since: number; phase: "child" | "gate" } };
const MEM_RECORD_MS = 30000;
/** How long the processes of a stopped or timed-out command get between SIGTERM and SIGKILL. */
const COMMAND_GRACE_MS = 2000;
/** A command's exit status as a result: 0 is ok; otherwise the error names the status, or the signal (exitMeaning). */
function exitResult(status: number): { exitCode: number | null; signal: string | null; error?: string } {
  const meaning = exitMeaning(status);
  return status === 0 ? meaning : { ...meaning, error: meaning.signal ? `Command killed by ${meaning.signal}` : `Command exited ${status}` };
}
/** A4, P29: A child admitted within this window may not show in MemAvailable yet; its share is reserved explicitly. */
const MEM_WARMUP_MS = 30000;
/** Quota refusals in a row that find a provider's usage window used up while pi is still retrying. */
const QUOTA_REFUSALS = 2;
const ignoreMissing = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const callOf = (exec: string) => exec.slice(0, exec.lastIndexOf("#"));
const shutdownError = () => Object.assign(new Error("executor shutdown; call resumes on recovery"), { name: "ExecutorShutdown" });
const extension = fileURLToPath(new URL(`../../agent/extension.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url));
const entriesFor = callEntries;
const current = (journal: JournalHandle, call: string) => entriesFor(journal, call).findLast(e => e.type === JT.exec)?.exec as string | undefined;
const sealed = (journal: JournalHandle, call: string) => entriesFor(journal, call).find(e => e.type === JT.sealed)?.result as CallResult | undefined;
const retiredCall = (journal: JournalHandle, call: string) => entriesFor(journal, call).some(e => e.type === "retired");
const has = (journal: JournalHandle, type: string, exec: string) => entriesOf(journal, type, exec).length > 0;
/** The run of executions of `call` whose launches failed for a reason of the environment, ending at `exec`: its first
 *  execution and the one before it (absent for the call's first). Undefined when `exec` did not fail so. */
function envFailedChain(journal: JournalHandle, call: string, exec: string): { first: string; before?: string } | undefined {
  if (!has(journal, "spawn-env-failed", exec)) return undefined;
  const execs = entriesFor(journal, call).filter(e => e.type === JT.exec).map(e => String(e.exec));
  let i = execs.lastIndexOf(exec);
  if (i < 0) return undefined;
  while (i > 0 && has(journal, "spawn-env-failed", execs[i - 1]!)) i--;
  return { first: execs[i]!, ...(i > 0 ? { before: execs[i - 1]! } : {}) };
}
/** The rid of the model request a follow-up naming a model makes (P12): derived, so withdrawing or replacing the
 *  follow-up withdraws its model request too. */
export const modelRid = (rid: string) => contentHash([rid, "model"]);
/** The model a call was asked to use and has not used yet: a follow-up's `model`, then each model send in order. One the
 *  child rejected or that was withdrawn does not count; one already used does not either — the child applied it, or an
 *  execution of the call answered with it — so the session's model and the pool's fallback rule again after that.
 *  Its next execution launches on it (P12, P37). */
export function requestedModel(journal: JournalHandle, call: string, followUp?: string): Model | undefined {
  const all = journal.entries(), execs = new Set(all.filter(e => e.type === JT.exec && e.call === call).map(e => String(e.exec)));
  const same = (a: Model, b: unknown) => (b as Model | undefined)?.provider === a.provider && (b as Model | undefined)?.id === a.id;
  const usedAfter = (m: Model, index: number) => all.some((e, i) => i > index && (e.type === "selected" || e.type === "model-used") && execs.has(String(e.exec)) && same(m, e.model));
  let wanted: Model | undefined;
  if (followUp) { const m = parseModel(followUp); if (!usedAfter(m, -1)) wanted = m; }
  for (const [index, e] of all.entries()) {
    // A failover's switch is not a request: an execution that ends before applying it leaves the choice to the pool.
    if (e.type !== "forward" || e.dest !== call || (e.envelope as Envelope | undefined)?.kind !== "model" || e.failover) continue;
    const delivered = all.find(r => r.type === "forward-delivered" && r.call === call && r.rid2 === e.rid2);
    if (delivered) { wanted = undefined; continue; } // applied by the child (now the session's model) or refused by it
    if (all.some(r => r.type === "forward" && r.dest === call && (r.envelope as Envelope).kind === "withdraw" && ((r.envelope as Envelope).body as { rids?: string[] }).rids?.includes(String(e.rid2)))) continue;
    const body = (e.envelope as Envelope).body as ModelBody;
    const m: Model = { provider: body.provider, id: body.model, ...(body.thinking ? { thinking: body.thinking as Model["thinking"] } : {}) };
    wanted = usedAfter(m, index) ? undefined : m;
  }
  return wanted;
}
/** Resolve symlinks safely, walking up to the nearest existing ancestor if `target` does not exist yet. */
async function resolveCanonicalPath(target: string): Promise<string> {
  const abs = resolve(target);
  try { return await realpath(abs); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return abs;
    const tail: string[] = [];
    let cur = abs;
    for (;;) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
      try { return join(await realpath(cur), ...tail); }
      catch (err) {
        if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return abs;
      }
    }
  }
}

/** Whether a non-command call can write files (matches writerLock semantics: writer !== false and edit/write tools). */
export function isWriterCall(t: Pick<CallTicket, "spec" | "agent">): boolean {
  const tools = t.spec.tools ?? t.agent.tools;
  return t.spec.writer ?? (!tools || tools.some(n => n === "edit" || n === "write"));
}

/** Return the normalized configured frozen prefix that contains `cwd`, or undefined if none matches. */
export async function matchedFreezePath(cwd: string, freezePaths: readonly string[] | undefined): Promise<string | undefined> {
  if (!freezePaths?.length) return undefined;
  const realCwd = await resolveCanonicalPath(cwd);
  for (const raw of freezePaths) {
    const realPrefix = await resolveCanonicalPath(raw);
    const rel = relative(realPrefix, realCwd);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))) {
      return resolve(raw);
    }
  }
  return undefined;
}

const callWid = (call: string) => /^(.*)@\d+\/.*@\d+$/.exec(call)?.[1];
function address(call: string) {
  const match = /^(.*)@(\d+)\/(.*)@(\d+)$/.exec(call);
  if (!match) throw new Error(`Invalid call identity: ${call}`);
  return { wid: match[1]!, key: match[3]!, gen: Number(match[4]) };
}

async function defaultModel(): Promise<string | undefined> {
  const path = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "settings.json");
  const settings = JSON.parse(await readFile(path, "utf8").catch(error => { if (error.code === "ENOENT") return "{}"; throw error; })) as { defaultProvider?: string; defaultModel?: string };
  return settings.defaultModel ? `${settings.defaultProvider ? `${settings.defaultProvider}/` : ""}${settings.defaultModel}` : undefined;
}

/** H1: A pool that does not resolve (a cycle, an empty list, an invalid entry) is a configuration error of the call,
 *  not a crash of the executor: the call that names it fails with a message that names the pool. */
class PoolUnresolved extends Error {
  constructor(pool: string, error: unknown) {
    super(`model-unavailable: pool "${pool}" does not resolve: ${error instanceof Error ? error.message : String(error)}`);
    this.name = "PoolUnresolved";
  }
}
/** A clean model-unavailable refusal (excluded candidates, router refusal, or pinned model mutation). */
class ModelUnavailable extends Error {
  constructor(message: string) {
    super(message.startsWith("model-unavailable:") ? message : `model-unavailable: ${message}`);
    this.name = "ModelUnavailable";
  }
}
function formatModel(m: Model): string {
  const base = m.provider ? `${m.provider}/${m.id}` : m.id;
  return m.thinking ? `${base}:${m.thinking}` : base;
}
function validThinking(v: unknown): Thinking | undefined {
  return typeof v === "string" && (thinkingLevels as readonly string[]).includes(v) ? v as Thinking : undefined;
}
function agentThinkingOf(t: CallTicket): Thinking | undefined {
  return validThinking(t.agent.thinking);
}
function withThinking(m: Model, fallback: Thinking | undefined): Model {
  return m.thinking || !fallback ? m : { ...m, thinking: fallback };
}
function lastSelectedThinking(journal: JournalHandle, call: string, recorded: Model): Thinking | undefined {
  const execs = new Set(entriesFor(journal, call).filter(e => e.type === JT.exec).map(e => String(e.exec)));
  const entry = journal.entries().findLast(e => e.type === "selected" && execs.has(String(e.exec)) && sameModel(e.model as Model | undefined, recorded));
  return validThinking((entry?.model as Model | undefined)?.thinking);
}
function routerConfigKey(cfg: RouterConfig | undefined): string {
  return cfg ? contentHash(cfg) : "";
}
function callPinStateKey(t: CallTicket): string {
  const wanted = requestedModel(t.journal, t.callId, t.model);
  const pinned = parentPinned(t);
  const all = t.journal.entries();
  let lastSeq = 0, count = 0;
  for (const e of all) {
    if (e.type === "forward" && e.dest === t.callId) {
      const k = (e.envelope as Envelope | undefined)?.kind;
      if (k === "model" || k === "withdraw") { count++; lastSeq = e.seq; }
    } else if (e.type === "forward-delivered" && e.call === t.callId) {
      lastSeq = Math.max(lastSeq, e.seq);
    }
  }
  return JSON.stringify([wanted ? formatModel(wanted) : "", pinned, count, lastSeq, t.model ?? ""]);
}
function latestContextTokens(entries: readonly SessionEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const u = e.message?.role === "assistant" ? e.message.usage : e.type === "usage" ? e.usage : undefined;
    if (!u) continue;
    const sum = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    if (sum > 0) return sum;
    if (typeof u.totalTokens === "number" && u.totalTokens > 0) return u.totalTokens;
  }
  return 0;
}
const isRateLimitedError = (text: string) => /\b429\b|rate.?limit|too many requests|request limit|per (second|minute)|\b[RT]PM\b/i.test(text);
/** P2, P9, P22: Construct the journal-owned execution authority under the engine's OS lock. */
/** Restart feedback: a resumed child believed the test loop it had started was still running and slept on it. Its
 *  previous execution was stopped (fenced), and with it every process its tools started, background ones included. */
export function continueMessage(dangling: readonly string[]): string {
  return "Your previous execution was interrupted and this one continues the task. Processes your tools started " +
    "(background ones included) were stopped with it: do not wait for them or their output; check what they left " +
    "and start again what is still needed. Tool calls whose outcomes are unknown: " + (dangling.join(", ") || "none") + ".";
}
/** EX2: Appended to every derived agent prompt, never to the pinned agent definition. */
export const CHILD_LIFECYCLE_NOTE = "Processes you start end when your turn ends: dsa stops every process of this call when it seals.\n" +
  "To run something that must outlive your turn (a long build, test suite or measurement), start it as a durable command call and end your turn:\n" +
  "  pi-durable-subagents run --request <unique id> --wake caller -- <program> [args…]\n" +
  "It keeps running after your turn; when it finishes you get a follow-up with its exit status and output tail.";
/** An asker hibernates while it waits (its execution is stopped to free the provider slot), so the answer says so. */
export const HIBERNATED_NOTE = "While you waited for the answer below your execution was stopped; processes your tools had " +
  "started (background ones included) were stopped with it. Check them before relying on them.";
/** D2: an answer bound to another question than the one its call hibernated on supersedes that one. */
function supersedes(sleeping: Entry, qid: unknown, rev: unknown): { superseded?: { qid: string; rev: number }[] } {
  return qid === sleeping.qid && rev === sleeping.rev ? {} : { superseded: [{ qid: String(sleeping.qid), rev: Number(sleeping.rev) }] };
}
/** D2: what the resumed asker is told of the question it hibernated on, when the answer it resumes with is another's. */
function withdrawn(entries: readonly Entry[], call: string, sleeping: Entry, qid: unknown, rev: unknown): string {
  if (qid === sleeping.qid && rev === sleeping.rev) return "";
  const text = attentionEntries(entries).find(e => e.item.call === call && e.item.qid === sleeping.qid && e.item.rev === sleeping.rev)?.item.text;
  return ` Your later question "${text ?? String(sleeping.qid)}" is withdrawn: the answer below is to your earlier question. Ask again if you still need it answered.`;
}
/** A launch failure the environment causes (the command or its interpreter is missing or not executable): fixing the
 *  environment, or another orchestrator started from a better one, makes the same launch work. */
export const environmentSpawnError = (error: unknown) => ["ENOENT", "EACCES"].includes(String((error as NodeJS.ErrnoException | undefined)?.code));
/** The default wait before an environment launch failure is retried (an orchestrator restart retries at once). */
export const SPAWN_RETRY_MS = 60_000;
/** A call's environment launch failures print one console line at the first, then at most one per this interval. */
export const SPAWN_CONSOLE_MS = 600_000;
export default function createExecutor(ledgers: Ledgers, options: { memory?: () => Promise<number>; sweepMs?: number; effects?: CallEffects; containment?: Containment;
  /** The pi subagents run (absolute; the orchestrator resolved it at start); a bare `pi` from PATH without one. */
  pi?: string; spawnRetryMs?: number;
  /** Tests: the directory sync of an inbox cleanup (kernel/journal.ts syncDirectory by default). */
  syncDirectory?: (dir: string) => Promise<void>;
  /** Tests: the pre-intent preparation of a command start (platform/command.ts prepareCommand by default: the Windows
   *  owner's compilation), so its staging lifetime can be exercised where no Windows compiler exists. */
  prepareCommand?: (spec: CommandSpawn) => Promise<CommandPrep | undefined>;
  /** Tests: exit-record reader for command attempts (platform/command.ts readExitRecord by default). */
  readExitRecord?: (dir: string) => Promise<{ status: number; at: number } | undefined>;
  /** Tests: platform override for Windows-specific command exit handling (defaults to `IS_WINDOWS ? "win32" : process.platform`). */
  platform?: NodeJS.Platform;
  /** Observes each slot attempt that admitted nothing: the execution and the providers it found full. */
  attempted?: (exec: string, full: readonly string[]) => void } = {}): Executor {
  const { home, config, orch } = ledgers;
  const containment = options.containment ?? serialContainment(), effects = options.effects ?? createEffects(ledgers);
  const piCommand = options.pi ?? "pi";
  // The command start's pre-intent preparation: the Windows owner compilation (cancellable), nothing on POSIX.
  const prepareStart = options.prepareCommand ?? stageCommand;
  const readCommandExit = options.readExitRecord ?? readExitRecord;
  const isWin = (options.platform ?? (IS_WINDOWS ? "win32" : process.platform)) === "win32";
  const active = new Map<string, Active>(), completed = new Map<string, Promise<CallResult>>(), journals = new Map<string, JournalHandle>();
  let queue: Promise<unknown> = Promise.resolve(), closed = false;
  let suspending: Promise<void> | undefined;
  let sweeping: Promise<void> | undefined;
  // F1: execs whose fence failed in this process; they are retried only by the sweep.
  const failing = new Set<string>();
  // F2: a sweep error is transient: report it and retry at the next K1; it never blocks dispatch.
  /** The sweep state of settled journals not decoded (recover with `settled`). */
  const seeds = new WeakMap<JournalHandle, ReturnType<typeof seededSweep>>();
  const sweep = () => {
    if (!sweeping) sweeping = sweepExecutions([...journals.values()].filter(j => !j.closed), containment, { failing: exec => failing.has(exec), fenced: swept, seeded: journal => seeds.get(journal),
      // A sweep's own failure never schedules another sweep: the interval is its retry.
      failed: (journal, exec, call, error) => fenceFailed(journal, exec, call, error, false) })
      .catch(error => console.error(`durable-subagents: sweep failed, retrying in K1: ${String(error)}`)).finally(() => { sweeping = undefined; });
  };
  const sweepTimer = setInterval(sweep, options.sweepMs ?? 30000);
  sweepTimer.unref();
  // F1: a failed fence parks its call, and the sweep is the only retry. A transient stall (a PowerShell/CIM scan that
  // misses the Windows budget) must not keep the call parked for a whole sweep interval: one prompt sweep is requested
  // per fence failure that did not come from a sweep, so a probe that keeps failing is retried at the interval, as before.
  let sweepSoon: ReturnType<typeof setTimeout> | undefined;
  const sweepNow = () => {
    if (sweepSoon || sweeping || closed) return;
    sweepSoon = setTimeout(() => { sweepSoon = undefined; if (!closed) sweep(); }, 0);
    sweepSoon.unref();
  };
  const waiters = new Set<() => void>();
  const inbox = (call: string) => { const a = address(call); return callInbox(home, a.wid, a.key, a.gen); };
  const outbox = Outbox.open(outboxRoot(home), "orch", inbox);
  // Serial sections contain durable transitions, never slot waits, process waits or fences.
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn); queue = next.catch(() => {}); return next;
  };
  const wake = () => { for (const fn of waiters) fn(); waiters.clear(); };
  // F3, A1: fold only orchestrator entries appended since the last fold (ledger.ts, shared with `status`).
  const ledger = emptyLedger();
  const folded = () => foldLedger(ledger, orch.entries());
  /** A4: guards read the settings recorded in the ledger (config.json changes are recorded between admissions). */
  const settings = () => settingsOf(folded(), config);
  const holdings = () => holdingsOf(folded());
  const skipped = (pool: string, model: Model) => (folded().skips.get(`${pool}\n${model.provider}/${model.id}`) ?? 0) > Date.now();
  /** A provider whose usage window is used up admits no call until its next try, and then one probe at a time. */
  const unavailable = (provider: string | undefined) => {
    const x = provider ? folded().exhausted.get(provider) : undefined;
    return !!x && (Date.now() < x.nextTry || x.probe !== undefined);
  };
  async function release(exec: string) {
    await serial(async () => { for (const h of holdings().filter(e => e.exec === exec)) await orch.append("release", { pool: h.pool, slot: h.slot, exec }); });
    wake();
  }
  function tracked(journal: JournalHandle, exec: string): ProcInfo[] {
    return trackedState(journal, exec).rows;
  }
  /** Persist every newly seen identity, tagged or not: a process that later clears its tag and leaves the tree must
   *  still be fenced after an orchestrator restart. */
  async function track(journal: JournalHandle, exec: string, found?: ProcInfo[]) {
    const known = tracked(journal, exec);
    found ??= (await containment.scan(new Map([[exec, known]]), { maxAgeMs: config.k?.trackerMs ?? 1000 })).get(exec) ?? [];
    await serial(async () => {
      const { ids } = trackedState(journal, exec);
      for (const p of found) if (p.start && !ids.has(`${p.pid}:${p.start}`)) {
        await journal.append("tracked", { exec, pid: p.pid, start: p.start }); trackedState(journal, exec);
      }
    });
    return found;
  }
  /** P22, F1: Fence an execution; false when its processes did not provably exit. With `park` the call instead waits,
   *  unsealed and without a new execution, until a sweep proves retirement (suspend/shutdown still interrupt it). */
  async function fence(journal: JournalHandle, exec: string, opts: { child?: Spawned; park?: Active; call?: string } = {}): Promise<boolean> {
    opts.child?.stdin.end();
    if (has(journal, JT.fenced, exec)) return true;
    if (!failing.has(exec)) {
      let retired = false;
      try {
        if (exec.startsWith("command:")) await containment.fence(exec, []);
        else await fenceAgent(containment, journal, exec, tracked(journal, exec), opts.child);
        retired = true;
      }
      catch (error) { await fenceFailed(journal, exec, opts.call ?? callOf(exec), error); }
      if (retired) { await fenceSucceeded(journal, exec); return true; }
    }
    if (!opts.park) return false;
    await parked(opts.park, journal, exec);
    return true;
  }
  async function fenceSucceeded(journal: JournalHandle, exec: string) {
    failing.delete(exec);
    await serial(async () => {
      if (!has(journal, JT.fenced, exec)) await journal.append(JT.fenced, { exec });
      await resolveFenceAttention(journal, exec);
    });
  }
  /** F1: A fence timeout is recorded once with one unknown attention item for the origin; any failure parks the exec.
   *  `prompt` asks for one immediate sweep, which is the only retry of a parked call (a sweep never asks itself). */
  async function fenceFailed(journal: JournalHandle, exec: string, call: string, error: unknown, prompt = true) {
    if (!failing.has(exec)) console.error(`durable-subagents: fence of ${exec} failed: ${String(error)}`);
    failing.add(exec);
    if (/Fence timeout/.test(String(error))) await serial(() => recordFenceFailure(journal, exec, call, error));
    if (prompt) sweepNow();
  }
  async function parked(a: Active, journal: JournalHandle, exec: string) {
    a.parking = exec;
    for (const fn of a.onPark) fn();
    try {
      while (!has(journal, JT.fenced, exec)) {
        if (closed || a.suspended) throw shutdownError();
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, config.k?.trackerMs ?? 1000); a.wake = () => { clearTimeout(timer); resolve(); }; });
      }
    } finally { a.parking = undefined; }
  }
  /** F1: Wait for a run to settle, or to park on an unfenced execution (a stop/retire never waits on a stuck fence). */
  function settledOrParked(a: Active): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (a.parking) return resolve(undefined);
      const now = () => resolve(undefined);
      a.onPark.add(now);
      void a.promise.then(resolve, reject).finally(() => a.onPark.delete(now));
    });
  }
  /** P23, F1: A sweep proved an exec retired: commit the fence, free its slots and resume or settle its call. */
  async function releaseQuarantinedWriter(journal: JournalHandle, call: string) {
    const own = entriesOf(journal, "quarantine-exec").filter(e => String(e.call) === call);
    if (!own.length || !own.every(e => has(journal, JT.fenced, String(e.exec)))) return;
    const writers = [...folded().writers.entries()].filter(([, owner]) => owner.call === call);
    if (!writers.length) return;
    await serial(async () => {
      for (const [root, owner] of writers) await orch.append("writer-release", { root, call: owner.call, ended: true });
    });
    wake();
  }
  async function swept(journal: JournalHandle, exec: string, call: string, wasFenced: boolean) {
    if (exec.startsWith("gate:")) { failing.delete(exec); await serial(() => gateRetired(journal, exec)); return; }
    await fenceSucceeded(journal, exec);
    if (wasFenced) return;
    await release(exec);
    if (entriesOf(journal, "quarantine-exec").some(e => String(e.call) === call)) await releaseQuarantinedWriter(journal, call);
    const a = active.get(call);
    if (a) { a.wake(); return; }
    if (closed || sealed(journal, call) || current(journal, call) !== exec || !entriesFor(journal, call).some(e => e.type === "stop-intent")) return;
    const { key, gen } = address(call);
    await finish(journal, call, exec, buildCallResult({ key, gen, status: "stopped", output: "" }));
  }
  // E4: a malformed native session line is skipped exactly like pi does, and recorded once per line.
  const corruptions = new Set<string>();
  async function readCall(journal: JournalHandle, call: string): Promise<SessionEntry[]> {
    const a = address(call), { entries, corrupt } = await readSessionState(callSession(home, a.wid, a.key, a.gen));
    for (const line of corrupt) {
      const id = `${call}\n${line}`;
      if (corruptions.has(id)) continue;
      corruptions.add(id);
      if (journal.entries().some(e => e.type === "session-corrupt" && e.call === call && e.line === line)) continue;
      console.error(`durable-subagents: skipped malformed line ${line} of the session of ${call}`);
      await journal.append("session-corrupt", { call, line });
    }
    return entries;
  }
  // E2: inbox files are deleted once their resolution is durable: a child receipt (after an fsync of the session)
  // or the call's seal. The child never re-applies a resolved request: its receipts are in the session it recovers.
  const collected = new Map<string, Set<string>>();
  // Per call: what the periodic checks need from its session, folded over appended entries only (digest.ts).
  const folds = new Map<string, SessionFold>();
  const digestOf = (call: string, entries: readonly SessionEntry[]) => {
    let fold = folds.get(call);
    // Only a running call keeps its fold (it ends with the call); a one-off read (recovery, retirement) folds once.
    if (!fold) { fold = new SessionFold(call); if (active.has(call)) folds.set(call, fold); }
    return fold.update(entries);
  };
  const forgetCall = (call: string) => { const a = address(call); forgetSession(callSession(home, a.wid, a.key, a.gen)); folds.delete(call); };
  async function collectReceipts(call: string, entries: SessionEntry[]) {
    const done = collected.get(call) ?? new Set<string>(); collected.set(call, done);
    const fresh = new Set<string>();
    for (const rid of digestOf(call, entries).receipts.keys()) if (!done.has(rid) && !/^\.|[/\\\0]/.test(rid)) fresh.add(rid);
    if (!fresh.size) return;
    // Windows refuses FlushFileBuffers on a read-only handle; open read/write there (the session is ours to flush).
    const a = address(call), file = await open(callSession(home, a.wid, a.key, a.gen), process.platform === "win32" ? "r+" : "r");
    try { await file.sync(); } finally { await file.close(); }
    const sender = await outbox, dir = inbox(call);
    for (const rid of fresh) {
      await sender.markResolved(rid);
      await unlink(join(dir, `${fileId(rid)}.json`)).catch(ignoreMissing);
      done.add(rid);
    }
  }
  /** Remove a sealed call's inbox files, then sync the directory: the removals are durable before anything recorded
   *  after them (a `recovered` receipt). The directory is synced whenever it exists, also when it is already empty (an
   *  earlier attempt may have removed the files and failed to sync); a failure rejects (the caller records no receipt). */
  async function collectSealed(call: string) {
    const sender = await outbox, dir = inbox(call);
    let exists = true;
    for (const name of await readdir(dir).catch(error => { ignoreMissing(error); exists = false; return []; })) {
      if (name.endsWith(".json") && !name.startsWith(".")) await sender.markResolved(name.slice(0, -5));
      await rm(join(dir, name), { force: true });
    }
    if (exists) await (options.syncDirectory ?? syncDirectory)(dir);
  }
  /** Sealed or retired calls a batched recovery read, finished by finishRecovery. */
  const unfinished: { journal: JournalHandle; calls: string[] }[] = [];
  /** The end of the recovery of sealed or retired calls, after republication: the inbox cleanup of the sealed ones (E2),
   *  then each call's `recovered` receipt (recovered.ts), once. A failed cleanup records none: the next start recovers
   *  the call again. */
  async function finishCalls(journal: JournalHandle, calls: readonly string[]) {
    for (const call of calls) {
      // F1: an execution whose fence failed is fenced again by every start (and the sweep) until it is: no receipt yet.
      let clean = entriesFor(journal, call).every(e => e.type !== JT.exec || has(journal, JT.fenced, String(e.exec)));
      if (clean && sealed(journal, call)) await collectSealed(call).catch(error => { clean = false; console.error(`durable-subagents: inbox cleanup of ${call} failed: ${String(error)}`); });
      if (clean) await serial(async () => {
        if (!journal.closed && !completeCalls(journal, address(call).wid).has(call)) await journal.append(RECOVERED, { call, v: RECOVERY_VERSION });
      });
    }
  }
  /** P7, P27: Record forward-delivered once when a forward's child receipt is first observed; serial sections only. */
  /** The reply to a model send says which model and when it applies (orchestrator ledger `send-note`, once per rid). */
  async function note(rid: string, model: string, effect: string, pool?: string) {
    if (!orch.entries().some(e => e.type === "send-note" && e.rid === rid)) await orch.append("send-note", { rid, model, effect, ...(pool ? { pool } : {}) });
  }
  async function forwardsDelivered(journal: JournalHandle, call: string, entries: SessionEntry[]) {
    const retired = entriesOf(journal, "forward-retired"), delivered = entriesOf(journal, "forward-delivered");
    const open = entriesOf(journal, "forward").filter(e => e.dest === call &&
      !retired.some(r => r.rid2 === e.rid2) && !delivered.some(r => r.rid2 === e.rid2 && r.call === call));
    if (!open.length) return;
    const receipts = digestOf(call, entries).receipts;
    for (const e of open) {
      const receipt = receipts.get(String(e.rid2)); if (!receipt) continue;
      const reason = receipt.customType === CT.rejected ? receipt.data?.reason : undefined;
      await journal.append("forward-delivered", { rid: e.rid, rid2: e.rid2, call, ...(reason !== undefined ? { reason: String(reason) } : {}) });
    }
  }
  async function retireForwards(journal: JournalHandle, call: string) {
    const entries = await readCall(journal, call);
    await forwardsDelivered(journal, call, entries);
    const receipts = new Set(entries.map(receiptId).filter(rid => rid !== undefined));
    for (const e of [...forwardsTo(journal, call)]) {
      if (!receipts.has(String(e.rid2)) && !entriesOf(journal, "forward-retired").some(r => r.rid2 === e.rid2)) {
        // A notify the call never received is not lost: it becomes a pending note (before its forward is retired, so a
        // crash in between finds the forward open again and the note is written once). A withdrawn one is not.
        const envelope = e.envelope as Envelope;
        const withdrawn = forwardsTo(journal, call).some(r => (r.envelope as Envelope).kind === "withdraw" && ((r.envelope as Envelope).body as { rids?: string[] }).rids?.includes(String(e.rid2)));
        if (envelope.kind === "notify" && !withdrawn && !entriesOf(journal, PENDING_NOTE).some(r => r.rid === e.rid))
          await journal.append(PENDING_NOTE, { rid: e.rid, call, key: address(call).key, message: String((envelope.body as { message?: unknown } | undefined)?.message ?? "") });
        // A follow-up the call never took is not lost either: the orchestrator opens the next generation with it (or a
        // later follow-up takes it along). A stop is final and drops it; a withdrawn one is gone.
        const reopen = envelope.kind === "follow-up" && !withdrawn && sealed(journal, call)?.status !== "stopped";
        await journal.append("forward-retired", { rid: e.rid, rid2: e.rid2, reason: reopen ? UNDELIVERED_FOLLOW_UP : "retired-without-child-receipt" });
      }
      await (await outbox).markResolved(String(e.rid2));
    }
  }
  async function recordUsage(t: CallTicket, values: { id: string; usage: Usage }[]) {
    await serial(async () => {
      for (const u of values) if (!usageIds(t.journal, t.callId).has(u.id)) await t.journal.append("usage", { call: t.callId, ...u });
      await workflowReached(t);
    });
  }
  const effectiveWorkflowBudget = (t: CallTicket) => t.workflowBudget ?? settings().defaultUsageBudget;
  async function workflowReached(t: CallTicket) {
    const hit = reached(totalUsage(entriesOf(t.journal, "usage")), effectiveWorkflowBudget(t)), id = `budget:${t.wid}`;
    if (hit && !entriesOf(t.journal, JT.attention).some(e => isEntry(e, JT.attention) && e.item.id === id))
      await t.journal.append(JT.attention, { item: { id, rev: 1, kind: "budget", text: "Workflow budget reached", wid: t.wid } });
    return hit;
  }
  const roots = worktreeRoots(), writes = new WorktreeIndex();
  // A journal not decoded (a settled workflow) has no open reminder and only ended calls: nothing of it is indexed.
  const indexed = () => writes.scan([...journals.values()].filter(j => j.loaded !== false));
  const endedCall = (call: string) => writes.ended(call) || journals.get(callWid(call) ?? "")?.loaded === false;
  const origin = (w: WorktreeWrite) => writes.origin(w.journal) ?? orch.entries().find(e => e.type === JT.created && e.wid === address(w.call).wid)?.origin;
  // Serial sections only: wrote and attention are durable before another writer or seal can interleave.
  /** Remind of every pair of calls that wrote in `root` and have not ended, once per pair and journal. The index must be
   *  current; each append here is indexed at once (only that journal is read). */
  async function remind(root: string) {
    const live = writes.live(root);
    for (let i = 0; i < live.length; i++) for (let k = i + 1; k < live.length; k++) {
      const [first, second] = WorktreeIndex.order(live[i]!, live[k]!), id = worktreePair(first.call, second.call);
      // A retry after a partial cross-workflow append keeps the reminder (and its writer) as first written.
      const prior = writes.reminder(id), secondWid = address(second.call).wid;
      const targets = origin(first) === origin(second) ? [prior && prior.wid !== secondWid ? first : second] : [second, first];
      const item = prior ?? { id, rev: 1, kind: "conflict" as const, call: second.call, wid: secondWid,
        text: `${worktreeLabel(first.call)} and ${worktreeLabel(second.call)} both write in ${root} (edit/write seen); assign one owner or move one to its own worktree` };
      for (const target of targets) if (!writes.remindedIn(id, target.journal))
        { await target.journal.append(JT.attention, { item: { ...item, wid: address(target.call).wid } }); writes.scan([target.journal]); }
    }
  }
  async function wrote(t: CallTicket, exec: string, cwd: string, path: string) {
    const root = await roots(cwd, path); if (!root) return;
    await serial(async () => {
      if (sealed(t.journal, t.callId) || has(t.journal, JT.fenced, exec) || current(t.journal, t.callId) !== exec) return;
      if (indexed().has(exec, root)) return;
      const after = writes.live(root).map(w => w.call).filter(c => c !== t.callId);
      await t.journal.append("wrote", { exec, root, ...(after.length ? { after } : {}) });
      writes.scan([t.journal]);
      await remind(root);
    });
  }
  /** Close the reminders of pairs where `call` (or, without one, any participant) ended. */
  async function resolveWorktrees(call?: string) {
    for (const { id, journal, item } of indexed().open()) {
      const pair = worktreeCalls(id);
      if (call ? pair.includes(call) : pair.some(endedCall))
        await journal.append(JT.attentionResolved, { id, rev: item.rev, resolution: "ended" });
    }
  }
  async function retireAttention(journal: JournalHandle, call: string) {
    await resolveWorktrees(call);
    for (const { item } of attentionEntries(journal.entries())) {
      if (item.kind === "finished" || item.id === `unknown:${call}` || item.id.startsWith("fence:")) continue;
      // P32: the identity-conflict note reports what a kept worktree holds; the call ending repairs nothing, so a seal or a
      // recovery leaves it open for the person to see and act on.
      if (isWorktreeConflict(item.id, call)) continue;
      if (item.call === call && !journal.entries().some(r => r.type === JT.attentionResolved && r.id === item.id && r.rev === item.rev))
        await journal.append(JT.attentionResolved, { id: item.id, rev: item.rev, resolution: "retired" });
    }
  }
  /** P15, AC4: A call sealed `unknown` raises exactly one unknown item for its origin; seal and recovery both run this. */
  async function unknownAttention(journal: JournalHandle, call: string) {
    const result = sealed(journal, call), id = `unknown:${call}`;
    if (result?.status !== "unknown" || journal.entries().some(e => isEntry(e, JT.attention) && e.item.id === id)) return;
    const text = `Call ${call} ended with an unknown outcome: ${result.error || "no evidence of what it did"}. It was not re-run; check its effects before continuing.`;
    await journal.append(JT.attention, { item: { id, rev: 1, kind: "unknown", text, wid: address(call).wid, call } });
  }
  async function finish(journal: JournalHandle, call: string, exec: string, result: CallResult) {
    const a = active.get(call);
    // A refused call (CallTicket.refusal or freezePaths refusal) runs none of the pre-seal effects (gate, output publication): it did no work.
    if (a && a.ticket.refusal === undefined && !a.refused && !sealed(journal, call) && !["stopped", "timeout", "budget"].includes(result.status)) {
      const started = Date.now(), prior = activeTotal(journal.entries(), call);
      const check = async () => {
        if (stopped(a)) a.controller.abort();
        if (a.ticket.spec.timeoutMs !== undefined && prior + Date.now() - started >= a.ticket.spec.timeoutMs) {
          a.controller.abort();
          await serial(async () => { if (!has(journal, "timeout-intent", exec)) await journal.append("timeout-intent", { exec, call }); });
        }
        if (reached(totalUsage(journal.entries(), call), a.ticket.spec.budget)) a.controller.abort();
      };
      let checking = Promise.resolve();
      const timer = setInterval(() => { checking = checking.then(check); }, config.k?.trackerMs ?? 1000);
      try {
        await check(); await launchGate(a, exec, "gate");
        if (!interrupted(a)) result = await effects.beforeSeal(a.ticket, exec, result, { signal: a.controller.signal });
        await check();
      }
      catch (error) { result = buildCallResult({ key: result.key, gen: result.gen, status: "failed", output: result.output, error: String(error) }); }
      finally { clearInterval(timer); await checking; a.live = undefined; }
    }
    const value = await serial(async () => {
      const old = sealed(journal, call);
      if (old) return old;
      if (!seal({ sealed: false, exec: current(journal, call) ?? "" }, { exec })) throw new Error(`Stale seal: ${exec}`);
      if (!has(journal, JT.fenced, exec)) throw new Error(`Unfenced seal: ${exec}`);
      if (closed || active.get(call)?.suspended || journal.entries().some(e => e.type === "retired" && e.call === call)) throw shutdownError();
      if (entriesFor(journal, call).some(e => e.type === "stop-intent")) result = buildCallResult({ key: result.key, gen: result.gen, status: "stopped", output: "" });
      else if (has(journal, "timeout-intent", exec)) result = buildCallResult({ key: result.key, gen: result.gen, status: "timeout", output: "" });
      else if (a && reached(totalUsage(journal.entries(), call), a.ticket.spec.budget)) result = buildCallResult({ key: result.key, gen: result.gen, status: "budget", output: "" });
      result = { ...result, usage: totalUsage(journal.entries(), call) };
      await journal.append(JT.sealed, { call, exec, result });
      await retireForwards(journal, call);
      const selected = journal.entries().find(e => e.type === "selected" && e.exec === exec);
      if (selected?.pool && result.status === "ok") await orch.append("candidate-success", { pool: selected.pool, model: `${(selected.model as Model).provider}/${(selected.model as Model).id}`, exec });
      if (result.status === "ok") {
        const routerCfg = settings().router;
        if (routerCfg?.outcomeUrl) {
          const used = modelOf(journal, exec);
          reportRouterOutcome(routerCfg, {
            v: 1, callId: call, ...(originOf(address(call).wid) ? { sessionId: originOf(address(call).wid) } : {}),
            ...(used ? { model: formatModel(used), ...(used.provider ? { provider: used.provider } : {}) } : {}),
            outcome: "ok",
            reasonCode: "ok",
          });
        }
      }
      await retireAttention(journal, call);
      await unknownAttention(journal, call);
      return result;
    });
    await collectSealed(call).catch(error => console.error(`durable-subagents: inbox cleanup of ${call} failed: ${String(error)}`));
    await release(exec);
    if (a) await effects.afterSeal(a.ticket, value);
    return value;
  }
  const stopped = (a: Active) => a.stopped || entriesFor(a.ticket.journal, a.ticket.callId).some(e => e.type === "stop-intent");
  const interrupted = (a: Active) => closed || a.suspended || a.retired || stopped(a);
  // Restart (RestartBody): while one is decided no execution passes this gate, so the executions it finds live are all
  // there are; one that passes is live until its fence (or the end of its gates). Synchronous from the check to the mark.
  let paused = false;
  const unpaused = new Set<() => void>();
  async function launchGate(a: Active, exec: string, phase: "child" | "gate") {
    while (paused && !interrupted(a)) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(done, config.k?.trackerMs ?? 1000);
        function done() { clearTimeout(timer); unpaused.delete(done); resolve(); }
        unpaused.add(done); a.wake = done;
      });
    }
    if (!interrupted(a)) a.live = { exec, since: Date.now(), phase };
  }
  // Writer lock: one call that writes in a worktree runs there at a time. Ownership is durable (writer-hold/-release in
  // the orchestrator ledger) and lasts from the first admission to the call's seal or retirement, across executions,
  // hibernation and orchestrator restarts. Waiters are admitted in the order they first waited.
  const writerWaits = new Map<string, { root: string; since: number; holder?: string; recovered?: number }>();
  /** A waiter recovered from the journal keeps its place this long for its call to come back after a restart. */
  const RECOVERED_WAIT_MS = 60_000;
  async function writerRoot(t: CallTicket, cwd: string): Promise<string | undefined> {
    if (t.spec.isolation === "worktree") return;
    if (!isWriterCall(t)) return;
    return await roots(cwd, "x") ?? await realpath(cwd).catch(() => cwd);
  }
  /** Whether every execution of `call` was fenced: until then its processes may still write. */
  function writerFenced(entries: readonly Entry[], call: string): boolean {
    const fenced = new Set(entries.filter(e => e.type === JT.fenced).map(e => String(e.exec)));
    return entries.every(e =>
      (e.type !== JT.exec || callOf(String(e.exec)) !== call || fenced.has(String(e.exec))) &&
      (e.type !== "quarantine-exec" || String(e.call) !== call || fenced.has(String(e.exec)))
    );
  }
  /** An owner whose call ended (sealed, retired, revised away, its workflow done or pruned) and whose executions were
   *  all fenced no longer holds the lock. */
  function writerEnded(call: string): boolean {
    if (active.has(call)) return false;
    const { wid } = address(call), rev = Number(/^.*@(\d+)\//.exec(call)?.[1]);
    const journal = journals.get(wid), entries = journal && !journal.closed ? journal.entries() : readJournalSnapshot(journalPath(home, wid));
    if (!entries.length) return true;
    if (!writerFenced(entries, call)) return false;
    const revised = entries.findLastIndex(e => e.type === "revised");
    if (revised >= 0 && Number(entries[revised]!.revision) > rev) return true;
    return entries.some((e, i) => (e.type === JT.sealed || e.type === "retired") && e.call === call || i > revised && e.type === JT.done);
  }
  /** Serial sections only: whether `a` may write in `root` now; records the wait (durably, for status) when not. */
  async function writerAdmit(a: Active, root: string): Promise<boolean> {
    if ((settings().writerLock ?? "queue") === "off") return true;
    const t = a.ticket, call = t.callId;
    let owner = folded().writers.get(root)?.call;
    if (owner && owner !== call && writerEnded(owner)) { await orch.append("writer-release", { root, call: owner, ended: true }); owner = undefined; }
    if (owner === call) return true;
    const mine = writerWaits.get(call) ?? { root, since: t.journal.entries().find(e => e.type === "writer-wait" && e.call === call)?.ts ?? Date.now() };
    writerWaits.set(call, mine);
    delete mine.recovered;
    const waiting = (c: string, w: { recovered?: number }) => active.has(c) ? !interrupted(active.get(c)!)
      : w.recovered !== undefined && Date.now() - w.recovered < RECOVERED_WAIT_MS && !writerEnded(c);
    const earlier = [...writerWaits].filter(([c, w]) => c !== call && w.root === root && (w.since < mine.since || w.since === mine.since && c < call) && waiting(c, w)).map(([c]) => c);
    const holder = owner ?? earlier[0];
    if (!holder) {
      await orch.append("writer-hold", { root, call });
      writerWaits.delete(call);
      const waited = t.journal.entries().findLast(e => (e.type === "writer-wait" || e.type === "writer-acquired") && e.call === call);
      if (waited?.type === "writer-wait") {
        await t.journal.append("writer-acquired", { call, root });
        const item = attentionEntries(t.journal.entries()).find(x => x.item.id === `writer:${call}`)?.item;
        if (item && !t.journal.entries().some(e => e.type === JT.attentionResolved && e.id === item.id && e.rev === item.rev))
          await t.journal.append(JT.attentionResolved, { id: item.id, rev: item.rev, resolution: "acquired" });
      }
      return true;
    }
    const last = t.journal.entries().findLast(e => (e.type === "writer-wait" || e.type === "writer-acquired") && e.call === call);
    if (mine.holder !== holder && !(last?.type === "writer-wait" && last.holder === holder && last.root === root)) {
      await t.journal.append("writer-wait", { call, root, holder, ...(owner ? {} : { queued: true }) });
    }
    mine.holder = holder;
    const id = `writer:${call}`;
    if (!t.journal.entries().some(e => isEntry(e, JT.attention) && e.item.id === id)) {
      const h = address(holder);
      const text = `${worktreeLabel(call)} waits for the writer lock of ${root}: ${h.wid}/${h.key} ${owner ? "holds it" : "waits for it first"}. ` +
        `It starts when that call ends. To run it now: stop one of them, run it with writer:false (when it does not write there) or isolation:"worktree"`;
      await t.journal.append(JT.attention, { item: { id, rev: 1, kind: "conflict", text, wid: t.wid, call } });
    }
    return false;
  }
  async function writerRelease(call: string) {
    await serial(async () => {
      writerWaits.delete(call);
      for (const [root, owner] of folded().writers) if (owner.call === call) await orch.append("writer-release", { root, call });
    });
    wake();
  }
  /** The origin of a workflow (its `wf-created` entry, else the orchestrator ledger's `created`), cached once known. */
  const origins = new Map<string, string>();
  function originOf(wid: string): string | undefined {
    let o = origins.get(wid);
    if (o === undefined) {
      const journal = journals.get(wid);
      const value = journal?.entries().find(e => e.type === "wf-created")?.origin ?? orch.entries().find(e => e.type === JT.created && e.wid === wid)?.origin;
      if (typeof value === "string") origins.set(wid, o = value);
    }
    return o;
  }
  const widOf = (exec: string) => exec.slice(0, exec.indexOf("@"));
  /** Whether `origin` has reached `maxWipPerOrigin` concurrently running (memory-holding) agent executions. */
  function originWipFull(origin: string | undefined): boolean {
    const limit = settings().maxWipPerOrigin;
    if (limit === undefined || !origin) return false;
    let held = 0;
    for (const h of holdings()) if (h.pool === "memory" && originOf(widOf(h.exec)) === origin) held++;
    return held >= limit;
  }
  /** Slot precedence: every acquisition waiting now. `blockedOn`: the providers (and model pools) its latest attempt (at
   *  `at`) found full; `tried`: per provider, the model ids that attempt found full at either level. */
  const acquiring = new Map<string, { a: Active; call: string; origin?: string; since: number; resume: boolean; blockedOn: ReadonlySet<string>; tried: ReadonlyMap<string, ReadonlySet<string>>; at: number }>();
  /** Whether one more call on `provider/id` has room at both levels (provider slots, and the model's when it has any). */
  const room = (provider: string, id: string) => { const full = slotsFull(settings().providers, holdings(), provider, id); return !full.provider && !full.model; };
  /** Whether another waiter with precedence for `provider` found it (or its model there) full on a recent attempt and
   *  could take a slot now (its model has room too): then `exec` leaves the free slot to it. A waiter blocked only by
   *  its own model's limit holds back nothing. Precedence: a call that ran before (its session, cache and worktree are
   *  ready; a parent waits on it) before a fresh one; then the workflow origin holding fewer of the provider's slots;
   *  then the longer wait; then call id. */
  function yields(exec: string, provider: string): boolean {
    const me = acquiring.get(exec); if (!me) return false;
    const recent = 3 * (config.k?.trackerMs ?? 1000), now = Date.now();
    let held: Map<string | undefined, number> | undefined;
    const heldBy = (origin: string | undefined) => {
      if (!held) { held = new Map(); for (const h of holdings()) if (h.pool === provider) { const o = originOf(widOf(h.exec)); held.set(o, (held.get(o) ?? 0) + 1); } }
      return held.get(origin) ?? 0;
    };
    for (const [other, w] of acquiring) {
      if (other === exec || now - w.at >= recent || interrupted(w.a)) continue;
      const ids = w.tried.get(provider);
      if (!ids || ![...ids].some(id => room(provider, id))) continue;
      if (w.resume !== me.resume) { if (w.resume) return true; continue; }
      const mine = heldBy(me.origin), theirs = heldBy(w.origin);
      if (theirs !== mine) { if (theirs < mine) return true; continue; }
      if (w.since !== me.since ? w.since < me.since : w.call < me.call) return true;
    }
    return false;
  }
  /** Wait for a slot. The candidates are decided again on every attempt, inside the serial section that also applies
   *  config.json changes: a queued call follows a reloaded defaultModel, pool or limit, never a mix of two versions. */
  async function acquire(a: Active, exec: string, decide: () => Promise<Awaited<ReturnType<typeof launchModel>>>,
    ctx: { entries: readonly SessionEntry[]; previous?: string; resumedFromAnswer?: boolean }, writer?: string): Promise<{ model?: Model; continuation: boolean; env?: Record<string, string> }> {
    const t = a.ticket, since = Date.now();
    // An execution that never started (its launch failed for a reason of the environment) does not make a resume.
    const resume = !!t.continueFrom || t.journal.entries().some(e => e.type === JT.exec && e.call === t.callId && e.exec !== exec && !has(t.journal, "spawn-env-failed", String(e.exec)));
    const mine = { a, call: t.callId, origin: originOf(t.wid), since, resume, blockedOn: new Set<string>() as ReadonlySet<string>, tried: new Map() as ReadonlyMap<string, ReadonlySet<string>>, at: since };
    acquiring.set(exec, mine);
    try { return await acquireLoop(a, exec, decide, mine, ctx, writer); }
    finally { acquiring.delete(exec); }
  }
  async function acquireLoop(a: Active, exec: string, decide: () => Promise<Awaited<ReturnType<typeof launchModel>>>,
    mine: { since: number; resume: boolean; blockedOn: ReadonlySet<string>; tried: ReadonlyMap<string, ReadonlySet<string>>; at: number },
    ctx: { entries: readonly SessionEntry[]; previous?: string; resumedFromAnswer?: boolean }, writer?: string): Promise<{ model?: Model; continuation: boolean; env?: Record<string, string> }> {
    let continuation = false;
    let pinnedWait: { model: Model; since: number } | undefined;
    let waitMark = "";
    const t = a.ticket;
    /** Local pool/slot admission (byte-for-byte identical to 1.7.0 when router, maxRunning & maxWipPerOrigin are absent). Called serially. */
    const admitLocal = async (blocked: Set<string>, tried: Map<string, Set<string>>): Promise<Model | undefined> => {
      const maxRunning = settings().maxRunning;
      if (maxRunning !== undefined && heldOn(holdings(), "memory") >= maxRunning) return;
      if (originWipFull(originOf(t.wid))) return;
      const decision = await decide(), pool = decision.pool;
      let models = decision.candidates;
      const pinned = decision.spill?.[0];
      const full = (m: Model) => { const f = slotsFull(settings().providers, holdings(), m.provider, m.id); return f.provider || f.model; };
      if (pinned && full(pinned)) {
        if (!sameModel(pinnedWait?.model, pinned)) pinnedWait = { model: pinned, since: Date.now() };
        const ms = settings().k?.resumeSpillMs;
        if (ms !== null && (ms ?? 120_000) >= 0 && Date.now() - pinnedWait!.since >= (ms ?? 120_000))
          models = [...models, ...spillCandidates(pinned, decision.spill!)];
      } else pinnedWait = undefined;
      const mark = pinnedWait ? JSON.stringify(pinnedWait.model) : "";
      if (mark !== waitMark) {
        await t.journal.append("slot-wait", { call: t.callId, exec, ...(pinnedWait ? { model: plainModel(pinnedWait.model), since: pinnedWait.since, pool } : {}) });
        waitMark = mark;
      }
      continuation = decision.continuation;
      for (const model of models) {
        const spilling = !!pinned && !sameModel(model, pinned);
        if (pool && (spilling || !continuation && models.length > 1) && skipped(pool, model)) continue;
        if (failedModel(modelFailures(t.journal, t.callId), model)) continue;
        // A pool entry with afterMs waits its turn: it is taken only once this acquisition has waited that long.
        if (model.afterMs !== undefined && Date.now() - mine.since < model.afterMs) continue;
        const provider = model.provider;
        if (unavailable(provider)) continue;
        const probe = provider !== undefined && folded().exhausted.has(provider);
        const holders = holdings().filter(e => e.pool === provider);
        const limit = settings().providers?.[provider ?? ""]?.slots ?? Infinity;
        // The model's own slots on its provider (when `providers.<p>.models[id]` exists) must have room too.
        const mpool = provider !== undefined ? modelPool(provider, model.id) : "", mlimit = modelLimit(settings().providers, provider, model.id);
        const mholders = mlimit === undefined ? [] : holdings().filter(e => e.pool === mpool);
        const providerFull = !capacity({ kind: "provider", holders: holders.length, capacity: limit });
        const modelFull = mlimit !== undefined && !capacity({ kind: "provider", holders: mholders.length, capacity: mlimit });
        if (providerFull || modelFull) {
          if (provider) {
            if (providerFull) blocked.add(provider);
            if (modelFull) blocked.add(mpool);
            tried.set(provider, (tried.get(provider) ?? new Set()).add(model.id));
          }
          continue;
        }
        if (provider && yields(exec, provider)) continue;
        // A burst of dispatches all read the same MemAvailable before any child has grown: subtract the children
        // admitted in the last 30 s (their memory is not visible yet), so a burst cannot over-commit the headroom.
        const perChild = settings().memory?.perChildMb ?? 300;
        const warming = holdings().filter(e => e.pool === "memory" && Date.now() - e.ts < MEM_WARMUP_MS).length;
        const measured = await (options.memory ?? availableMemory)(), available = measured - warming * perChild;
        const admitted = capacity({ kind: "memory", available, reserve: settings().memory?.reserveMb ?? 2048, perChild });
        // F3: every admitted dispatch is recorded; repeated refusals at most once per 30 s per call.
        if (admitted || a.refusedAt === undefined || Date.now() - a.refusedAt >= MEM_RECORD_MS) {
          await orch.append("mem", { available, admitted, exec, ...(warming ? { measured, warming } : {}) }); a.refusedAt = admitted ? undefined : Date.now();
        }
        if (!admitted) return;
        const memory = holdings().filter(e => e.pool === "memory");
        let memorySlot = 0; while (memory.some(e => e.slot === memorySlot)) memorySlot++;
        await orch.append("hold", { pool: "memory", slot: memorySlot, exec });
        if (provider) {
          let slot = 0; while (holders.some(e => e.slot === slot)) slot++;
          await orch.append("hold", { pool: provider, slot, exec });
          if (mlimit !== undefined) {
            let mslot = 0; while (mholders.some(e => e.slot === mslot)) mslot++;
            await orch.append("hold", { pool: mpool, slot: mslot, exec });
          }
          // After its next try, the first call admitted to a used-up provider is its probe: its first request
          // either goes through (the provider is available again) or is refused, which uses no quota.
          if (probe) await orch.append("provider-probe", { provider, exec });
        }
        const plain = plainModel(model);
        if (spilling && pinnedWait) {
          continuation = false;
          await t.journal.append("spilled", { call: t.callId, exec, pool, from: plainModel(pinned!), to: plain, waitedMs: Date.now() - pinnedWait.since });
        }
        execHoldsProviderSlot.set(exec, true);
        await t.journal.append("selected", { exec, model: plain, ...(pool ? { pool } : {}) });
        return plain;
      }
    };
    const effectiveRouterTarget = (): string => t.spec.model ?? t.agent.model ?? settings().defaultModel ?? "";
    const buildRouterRequest = (): { req: RouterRequest; recorded?: Model; recordedThinking?: Thinking; inheritedSessionThinking?: Thinking; freshFork: boolean; exactThinking?: Thinking; queryOpts: RouterQueryOptions } => {
      const exactThinking = t.exactMode?.mode === "exact" ? validThinking(t.exactCapture?.facts.thinking) : undefined;
      const recorded = sessionModel([...ctx.entries]);
      const rawSessionThinking = sessionThinking(ctx.entries);
      const recordedThinking = recorded ? (rawSessionThinking ?? lastSelectedThinking(t.journal, t.callId, recorded)) : undefined;
      const ownSegment = ctx.entries.some(e => e.type === "custom" && e.customType === CT.exec && typeof e.data?.exec === "string" && e.data.exec.startsWith(`${t.callId}#`));
      const freshFork = t.spec.context === "fork" && !t.continueFrom && !ownSegment;
      const wanted = requestedModel(t.journal, t.callId, t.model);
      let pinned = false;
      let currentModel: string | undefined;
      if (t.exactMode?.mode === "exact" && t.exactCapture) {
        pinned = true;
        const f = t.exactCapture.facts;
        currentModel = formatModel({ provider: f.provider, id: f.model, ...(exactThinking ? { thinking: exactThinking } : {}) });
      } else if (wanted) {
        pinned = true;
        currentModel = formatModel(wanted);
      } else if (recorded && !freshFork) {
        currentModel = formatModel(withThinking(recorded, recordedThinking));
        if (mine.resume && parentPinned(t)) pinned = true;
      }
      const target = t.spec.model ?? t.agent.model ?? settings().defaultModel;
      const isFailover = !!ctx.previous && (
        has(t.journal, "model-unavailable", ctx.previous) ||
        ctx.entries.some(e => e.type === "custom" && e.customType === CT.exhausted && e.data?.exec === ctx.previous) ||
        orch.entries().some(e => e.type === "provider-exhausted" && e.exec === ctx.previous)
      );
      const reason: RouterRequest["reason"] = isFailover ? "failover" : mine.resume ? "resume" : ctx.previous ? "failover" : "start";
      const metadata = ledgerIndex(orch.entries()).labels.get(t.wid) ?? {};
      const req: RouterRequest = {
        v: 1,
        callId: t.callId,
        sessionId: originOf(t.wid) ?? t.wid,
        ...(target ? { target } : {}),
        role: t.agent.name || t.spec.agent,
        ...(currentModel ? { currentModel } : {}),
        pinned,
        contextTokens: latestContextTokens(ctx.entries),
        excludeModels: [...(t.spec.excludeModels ?? [])],
        reason,
        metadata,
      };
      const defaultThinking = agentThinkingOf(t);
      const effectiveSessionThinking = recordedThinking ?? rawSessionThinking;
      const queryOpts: RouterQueryOptions = {
        ...(defaultThinking ? { defaultThinking } : {}),
        ...(recorded ? { sessionModel: recorded } : {}),
        ...(effectiveSessionThinking ? { sessionThinking: effectiveSessionThinking } : {}),
        freshFork,
        ...(t.exactMode?.mode === "exact" ? { exact: true, ...(exactThinking ? { exactThinking } : {}) } : {}),
      };
      return { req, recorded, recordedThinking, inheritedSessionThinking: rawSessionThinking, freshFork, exactThinking, queryOpts };
    };
    let routerRetry: { notBefore: number; routerKey: string; pinKey: string; targetKey: string } | undefined;
    for (;;) {
      let signal!: () => void;
      const changed = new Promise<void>(resolve => { signal = resolve; waiters.add(resolve); });
      const blocked = new Set<string>(), tried = new Map<string, Set<string>>();
      let waitMs: number | undefined;
      let routerEnv: Record<string, string> | undefined;
      // Phase 1: fast serial pre-check (and direct local path when no external router is configured).
      const phase1 = await serial(async (): Promise<
        | { kind: "admitted"; model: Model }
        | { kind: "stop" }
        | { kind: "wait" }
        | { kind: "backoff"; remainingMs: number }
        | { kind: "router"; cfg: RouterConfig; routerKey: string; pinKey: string; targetKey: string; req: RouterRequest; recorded?: Model; recordedThinking?: Thinking; inheritedSessionThinking?: Thinking; freshFork: boolean; exactThinking?: Thinking; queryOpts: RouterQueryOptions }
      > => {
        if (interrupted(a) || await workflowReached(t)) return { kind: "stop" };
        if (writer && !await writerAdmit(a, writer)) return { kind: "wait" };
        const routerCfg = settings().router;
        const rKey = routerConfigKey(routerCfg);
        const pKey = callPinStateKey(t);
        const tKey = effectiveRouterTarget();
        if (!routerCfg) {
          routerRetry = undefined;
          try {
            const m = await admitLocal(blocked, tried);
            return m ? { kind: "admitted", model: m } : { kind: "wait" };
          } finally { mine.blockedOn = blocked; mine.tried = tried; mine.at = Date.now(); }
        }
        // P0-2: Respect per-call routerRetryNotBefore across ordinary wake() calls unless router config, target, or call pin changed.
        if (routerRetry && routerRetry.routerKey === rKey && routerRetry.pinKey === pKey && routerRetry.targetKey === tKey) {
          const remaining = routerRetry.notBefore - Date.now();
          if (remaining > 0) return { kind: "backoff", remainingMs: remaining };
          routerRetry = undefined;
        } else if (routerRetry) {
          routerRetry = undefined;
        }
        const maxRunning = settings().maxRunning;
        if ((maxRunning !== undefined && heldOn(holdings(), "memory") >= maxRunning) || originWipFull(originOf(t.wid))) {
          mine.blockedOn = new Set(); mine.tried = new Map(); mine.at = Date.now();
          if (waitMark) {
            await t.journal.append("slot-wait", { call: t.callId, exec });
            waitMark = "";
          }
          return { kind: "wait" };
        }
        const built = buildRouterRequest();
        // Preserve prior blocked provider/model evidence across async router queries so yields() honors waiting priority.
        if (mine.tried.size > 0) mine.at = Date.now();
        return { kind: "router", cfg: routerCfg, routerKey: rKey, pinKey: pKey, targetKey: tKey, ...built };
      });
      let chosen: Model | undefined;
      if (phase1.kind === "admitted") {
        chosen = phase1.model;
      } else if (phase1.kind === "backoff") {
        waitMs = phase1.remainingMs;
      } else if (phase1.kind === "router") {
        // Phase 2: query external router OUTSIDE serial() so other calls and observations are never blocked.
        const queryCtl = new AbortController();
        const onOuterAbort = () => queryCtl.abort();
        a.controller.signal.addEventListener("abort", onOuterAbort, { once: true });
        a.abortRouter = () => queryCtl.abort();
        let route: RouterDecision;
        try {
          route = await queryRouter(phase1.cfg, phase1.req, queryCtl.signal, phase1.queryOpts);
        } finally {
          a.abortRouter = undefined;
          a.controller.signal.removeEventListener("abort", onOuterAbort);
        }
        if (interrupted(a)) { waiters.delete(signal); return { model: undefined, continuation }; }
        // Phase 3: validate freshness (P0-1) and commit ANY router decision inside serial().
        const phase3 = await serial(async (): Promise<
          | { kind: "admitted"; model: Model; env?: Record<string, string> }
          | { kind: "retry-now" }
          | { kind: "stop" }
          | { kind: "refuse"; reason: string }
          | { kind: "wait"; waitMs?: number }
        > => {
          if (interrupted(a) || await workflowReached(t)) return { kind: "stop" };
          // P0-1: Discard stale in-flight responses (including stale refuse/wait/proceed/local) if router config, effective target, or call pin changed.
          const liveRouterCfg = settings().router;
          if (routerConfigKey(liveRouterCfg) !== phase1.routerKey || callPinStateKey(t) !== phase1.pinKey || effectiveRouterTarget() !== phase1.targetKey) {
            routerRetry = undefined;
            return { kind: "retry-now" };
          }
          if (route.action === "refuse") {
            return { kind: "refuse", reason: route.reason };
          }
          if (route.action === "wait") {
            mine.blockedOn = new Set(); mine.tried = new Map(); mine.at = Date.now();
            routerRetry = { notBefore: Date.now() + route.retryAfterMs, routerKey: phase1.routerKey, pinKey: phase1.pinKey, targetKey: phase1.targetKey };
            const mark = `router:${route.reason}`;
            if (mark !== waitMark) {
              await t.journal.append("slot-wait", { call: t.callId, exec, router: true, since: Date.now(), reason: route.reason });
              waitMark = mark;
            }
            return { kind: "wait", waitMs: route.retryAfterMs };
          }
          if (route.action === "local") {
            try {
              if (writer && !await writerAdmit(a, writer)) return { kind: "wait" };
              const m = await admitLocal(blocked, tried);
              return m ? { kind: "admitted", model: m } : { kind: "wait" };
            } finally { mine.blockedOn = blocked; mine.tried = tried; mine.at = Date.now(); }
          }
          // route.action === "proceed"
          try {
            if (writer && !await writerAdmit(a, writer)) return { kind: "wait" };
            const maxRunning = settings().maxRunning;
            if (maxRunning !== undefined && heldOn(holdings(), "memory") >= maxRunning) return { kind: "wait" };
            if (originWipFull(originOf(t.wid))) return { kind: "wait" };
            const model = route.model, provider = model.provider;
            const holdSlots = liveRouterCfg!.holdProviderSlots === true;
            const plain = plainModel(model);
            const canContinue = !phase1.freshFork && !!phase1.recorded && sameModel(plain, phase1.recorded)
              && (!plain.thinking || plain.thinking === phase1.recordedThinking);
            const effThinking = t.exactMode?.mode === "exact"
              ? (plain.thinking ?? phase1.exactThinking)
              : canContinue
                ? (plain.thinking ?? phase1.recordedThinking ?? agentThinkingOf(t))
                : (plain.thinking ?? agentThinkingOf(t) ?? (!phase1.freshFork ? phase1.inheritedSessionThinking : undefined));
            const effective = withThinking(plain, effThinking);
            if (modelExcluded(effective, t.spec.excludeModels)) {
              return { kind: "refuse", reason: `model-unavailable: router selected excluded model ${formatModel(effective)}` };
            }
            let holders: ReturnType<typeof holdings> = [], mholders: ReturnType<typeof holdings> = [];
            let mpool = "", mlimit: number | undefined, probe = false;
            if (holdSlots && provider) {
              if (unavailable(provider)) return { kind: "wait" };
              probe = folded().exhausted.has(provider);
              holders = holdings().filter(e => e.pool === provider);
              const limit = settings().providers?.[provider]?.slots ?? Infinity;
              mpool = modelPool(provider, model.id);
              mlimit = modelLimit(settings().providers, provider, model.id);
              mholders = mlimit === undefined ? [] : holdings().filter(e => e.pool === mpool);
              const providerFull = !capacity({ kind: "provider", holders: holders.length, capacity: limit });
              const modelFull = mlimit !== undefined && !capacity({ kind: "provider", holders: mholders.length, capacity: mlimit });
              if (providerFull || modelFull) {
                if (providerFull) blocked.add(provider);
                if (modelFull) blocked.add(mpool);
                tried.set(provider, (tried.get(provider) ?? new Set()).add(model.id));
                return { kind: "wait" };
              }
              // P1-2: Restore yields() priority check under holdProviderSlots: true.
              if (yields(exec, provider)) return { kind: "wait" };
            }
            const perChild = settings().memory?.perChildMb ?? 300;
            const warming = holdings().filter(e => e.pool === "memory" && Date.now() - e.ts < MEM_WARMUP_MS).length;
            const measured = await (options.memory ?? availableMemory)(), available = measured - warming * perChild;
            const admitted = capacity({ kind: "memory", available, reserve: settings().memory?.reserveMb ?? 2048, perChild });
            if (admitted || a.refusedAt === undefined || Date.now() - a.refusedAt >= MEM_RECORD_MS) {
              await orch.append("mem", { available, admitted, exec, ...(warming ? { measured, warming } : {}) }); a.refusedAt = admitted ? undefined : Date.now();
            }
            if (!admitted) return { kind: "wait" };
            const memory = holdings().filter(e => e.pool === "memory");
            let memorySlot = 0; while (memory.some(e => e.slot === memorySlot)) memorySlot++;
            await orch.append("hold", { pool: "memory", slot: memorySlot, exec });
            if (holdSlots && provider) {
              let slot = 0; while (holders.some(e => e.slot === slot)) slot++;
              await orch.append("hold", { pool: provider, slot, exec });
              if (mlimit !== undefined) {
                let mslot = 0; while (mholders.some(e => e.slot === mslot)) mslot++;
                await orch.append("hold", { pool: mpool, slot: mslot, exec });
              }
              if (probe) await orch.append("provider-probe", { provider, exec });
            }
            if (waitMark) {
              await t.journal.append("slot-wait", { call: t.callId, exec });
              waitMark = "";
            }
            execHoldsProviderSlot.set(exec, holdSlots);
            continuation = canContinue;
            await t.journal.append("selected", { exec, model: plain, router: true, holdProviderSlots: holdSlots });
            return { kind: "admitted", model: plain, ...(route.env ? { env: route.env } : {}) };
          } finally { mine.blockedOn = blocked; mine.tried = tried; mine.at = Date.now(); }
        });
        if (phase3.kind === "retry-now") {
          waiters.delete(signal);
          continue;
        }
        if (phase3.kind === "refuse") {
          waiters.delete(signal);
          throw new ModelUnavailable(phase3.reason);
        }
        if (phase3.kind === "admitted") {
          chosen = phase3.model;
          routerEnv = phase3.env;
        } else if (phase3.kind === "wait") {
          waitMs = phase3.waitMs;
        }
      }
      if (!chosen) options.attempted?.(exec, [...blocked]);
      if (chosen || interrupted(a) || reached(totalUsage(t.journal.entries()), effectiveWorkflowBudget(t))) {
        waiters.delete(signal);
        return { model: chosen, continuation, ...(routerEnv ? { env: routerEnv } : {}) };
      }
      a.wake = signal;
      const timer = setTimeout(signal, waitMs ?? config.k?.trackerMs ?? 1000);
      try { await changed; } finally { clearTimeout(timer); waiters.delete(signal); }
    }
  }
  /**
   * EX5: the exactness of a call, decided once and recorded in the journal: "exact" (the child splices the pinned
   * capture) or "rebuilt" (the call runs as a fork, with the reason it could not be exact). A rebuilt call never
   * retries exact later: the recorded decision is the one every execution of the call uses.
   */
  async function exactMode(t: CallTicket): Promise<{ mode: "exact" | "rebuilt"; reason?: ExactReason } | undefined> {
    if (t.spec.context !== "exact") return undefined;
    const recorded = t.journal.entries().findLast(e => e.type === "exact-mode" && e.call === t.callId);
    if (recorded) return { mode: String(recorded.mode) as "exact" | "rebuilt", ...(recorded.reason ? { reason: String(recorded.reason) as ExactReason } : {}) };
    const capture = await readPinnedCapture(t.exactCapture?.path);
    const decision = exactDecision({ capture, configured: capture ? modelConfigured(settings(), capture.provider, capture.model) : false });
    const facts = t.exactCapture?.facts;
    await serial(() => t.journal.append("exact-mode", { call: t.callId, mode: decision.mode, ...(decision.reason ? { reason: decision.reason } : {}),
      ...(facts ? { capture: { sha256: facts.sha256, bytes: facts.bytes, at: facts.at, provider: facts.provider, model: facts.model, api: facts.api } } : {}) }));
    return decision;
  }

  /** P13, C5, C8: Decide holdings and CLI model restoration from the same fenced session. */
  async function launchModel(t: CallTicket, entries: SessionEntry[], previous?: string): Promise<{ candidates: Model[]; continuation: boolean; pool?: string; spill?: Model[] }> {
    const exclude = t.spec.excludeModels;
    const agentThinking = agentThinkingOf(t);
    // EX3: an exact call runs on the captured provider/model and thinking: no pool, no failover.
    if (t.exactMode?.mode === "exact" && t.exactCapture) {
      const capture = await readPinnedCapture(t.exactCapture.path);
      if (capture) {
        const capThinking = validThinking(capture.thinking);
        const m: Model = { provider: capture.provider, id: capture.model, ...(capThinking ? { thinking: capThinking } : {}) };
        if (modelExcluded(m, exclude)) throw new ModelUnavailable("all candidate models excluded by excludeModels");
        return { candidates: [m], continuation: false };
      }
    }
    const recorded = sessionModel(entries);
    const recordedThinking = recorded ? (sessionThinking(entries) ?? lastSelectedThinking(t.journal, t.callId, recorded)) : undefined;
    const ownSegment = entries.some(e => e.type === "custom" && e.customType === CT.exec && typeof e.data?.exec === "string" && e.data.exec.startsWith(`${t.callId}#`));
    const freshFork = t.spec.context === "fork" && !t.continueFrom && !ownSegment;
    const { defaultModel: configured, pools } = settings();
    const raw = t.spec.model ?? t.agent.model ?? configured ?? await defaultModel();
    const pool = raw && pools?.[raw] ? raw : undefined;
    const failures = modelFailures(t.journal, t.callId);
    // Resolve the default/spec pool first so pool definition errors (e.g. cyclic pools) still propagate as in baseline 1.7.0.
    let resolved: Model[];
    try { resolved = raw ? resolveModel(raw, pools) : [{ id: "" }]; }
    catch (error) { throw pool ? new PoolUnresolved(pool, error) : error; }
    // P0-3: Effective thinking level for any non-continuation launch without an explicit :thinking suffix
    // (matches pi --session behavior: agent default thinking, or inherited session thinking_level_change when no --thinking is passed).
    const inheritedThinking = agentThinking ?? (!freshFork ? sessionThinking(entries) : undefined);
    // P1-5: Check explicit model override (`send kind:model` / follow-up `t.model`) BEFORE rejecting an empty filtered pool under excludeModels.
    const wanted = requestedModel(t.journal, t.callId, t.model);
    if (wanted) {
      const canContinueWanted = recorded && !freshFork && recorded.provider === wanted.provider && recorded.id === wanted.id
        && (!wanted.thinking || wanted.thinking === recordedThinking);
      const effectiveWanted = canContinueWanted
        ? withThinking(recorded, recordedThinking ?? inheritedThinking)
        : withThinking(wanted, inheritedThinking);
      if (modelExcluded(effectiveWanted, exclude)) throw new ModelUnavailable("all candidate models excluded by excludeModels");
      if (!failedModel(failures, wanted)) {
        const keep = pool && resolved.some(m => m.provider === wanted.provider && m.id === wanted.id && !modelExcluded(withThinking(m, inheritedThinking), exclude)) ? pool : undefined;
        return canContinueWanted
          ? { candidates: [recorded], continuation: true, pool: keep }
          : { candidates: [wanted], continuation: false, pool: keep };
      }
    }
    const allowed = exclude?.length ? resolved.filter(m => !modelExcluded(withThinking(m, inheritedThinking), exclude)) : resolved;
    const candidates = allowed.filter(m => !failedModel(failures, m));
    const matches = (m: Model, other: Model | undefined) => sameModel(m, other) || !!other && t.journal.entries().some(e => e.type === "model-ready" && sameModel(e.selected as Model, m) && sameModel(e.model as Model, other));
    const candidate = recorded && candidates.some(m => matches(m, recorded));
    // Leave the session's model for the pool's others when its pool skips it after losses, or its provider's usage
    // window is used up; and at a new generation, go back to the pool's order of preference.
    // A new generation of a pool call starts from the pool also when the session's model is not one of its models
    // (switched outside it, or the follow-up named the pool).
    const skip = pool && (previous && has(t.journal, "model-unavailable", previous) || (candidate ? previous && ownSegment && skipped(pool, recorded!) || unavailable(recorded!.provider) || !ownSegment && !!t.continueFrom
      : !ownSegment && !!t.continueFrom));
    const effectiveRecorded = recorded ? withThinking(recorded, recordedThinking ?? agentThinking) : undefined;
    if (recorded && !freshFork && !skip && !failedModel(failures, recorded) && !modelExcluded(effectiveRecorded!, exclude)) return { candidates: [recorded], continuation: true, pool: candidate ? pool : undefined,
      spill: candidate && pool && !parentPinned(t) ? [recorded, ...candidates.map(m => matches(m, recorded) ? { ...m, id: recorded.id } : m)] : undefined };
    if (exclude?.length && !allowed.length) throw new ModelUnavailable("all candidate models excluded by excludeModels");
    if (!candidates.length) throw new Error(`model-unavailable: no usable model remains; ${String(failures.at(-1)?.reason ?? raw)}`);
    return { candidates, continuation: false, pool };
  }
  /** Resolve a bound answer before it waits for admission; also repairs an interrupted append pair. Called serially. */
  async function resolveBoundAnswer(journal: JournalHandle, call: string, qid: unknown, rev: unknown) {
    const id = `q:${call}:${qid}`;
    if (!journal.entries().some(e => e.type === JT.attentionResolved && e.id === id && e.rev === rev))
      await journal.append(JT.attentionResolved, { id, rev, resolution: "answered" });
  }
  async function questions(t: CallTicket, entries: SessionEntry[]) {
    await collectReceipts(t.callId, entries).catch(error => console.error(`durable-subagents: inbox cleanup of ${t.callId} failed: ${String(error)}`));
    await serial(async () => {
      await forwardsDelivered(t.journal, t.callId, entries);
      const digest = digestOf(t.callId, entries);
      for (const q of digest.questions) {
        const { qid, rev, question } = q;
        const id = `q:${t.callId}:${qid}`;
        if (!entriesOf(t.journal, JT.attention).some(r => isEntry(r, JT.attention) && r.item.id === id && r.item.rev === rev))
          await t.journal.append(JT.attention, { item: { id, rev, kind: "question", text: String(question), wid: t.wid, call: t.callId, qid, session: callSession(home, t.wid, t.key, t.gen), ...askFields(q) } });
        if (digest.answered.has(answerKey(qid, rev)) || t.journal.entries().some(e => e.type === "answer-bound" && e.call === t.callId && e.qid === qid && e.rev === rev))
          await resolveBoundAnswer(t.journal, t.callId, qid, rev);
        else if (digest.superseded.has(answerKey(qid, rev)) || supersededByBinding(t.journal.entries(), t.callId, qid, rev))
          await resolveQuestion(t.journal, t.callId, qid, rev, "superseded");
      }
      await resolveSuperseded(t.journal, t.callId);
      if (entries.length) await resolveCarried(t.journal, t.callId, digest.questions);
    });
  }
  /** D2, D4: close a question's attention item once (superseded, carried) unless already resolved. Called serially. */
  async function resolveQuestion(journal: JournalHandle, call: string, qid: unknown, rev: unknown, resolution: string) {
    const id = `q:${call}:${qid}`;
    if (attentionEntries(journal.entries(), id).some(e => e.item.rev === rev) && !journal.entries().some(e => e.type === JT.attentionResolved && e.id === id && e.rev === rev))
      await journal.append(JT.attentionResolved, { id, rev, resolution });
  }
  /** D2: the questions durable bindings superseded (answer-bound.superseded, the source of truth) resolve `superseded`:
   *  after a crash between the binding and its resolution, recovery and observation derive it. Called serially. */
  async function resolveSuperseded(journal: JournalHandle, call: string) {
    for (const b of journal.entries().filter(e => e.type === "answer-bound" && e.call === call && Array.isArray(e.superseded)))
      for (const s of b.superseded as { qid: unknown; rev: unknown }[]) await resolveQuestion(journal, call, s.qid, s.rev, "superseded");
  }
  /** D4: a question item of `call` that none of its executions asked (1.0.37 re-opened the questions of the session a
   *  generation continues) is resolved `carried`. `own`: the questions the call's executions asked. Called serially. */
  async function resolveCarried(journal: JournalHandle, call: string, own: readonly { qid: string; rev: number }[]) {
    for (const { item } of attentionEntries(journal.entries())) {
      if (item.kind !== "question" || item.call !== call || own.some(q => q.qid === item.qid && q.rev === item.rev)) continue;
      await resolveQuestion(journal, call, item.qid, item.rev, "carried");
    }
  }
  /** Model identity receipts are durable before the observer fences an unavailable execution. Serial sections only. */
  async function unavailableModel(journal: JournalHandle, exec: string, selected: Model, actual: Model, reason: string) {
    if (!has(journal, "model-unavailable", exec))
      await journal.append("model-unavailable", { exec, selected, actual, reason: `selected ${selected.provider}/${selected.id}, pi would use ${actual.provider ?? "none"}/${actual.id}: ${reason}`, until: Date.now() + MODEL_RETRY_MS });
  }
  function allowedModels(journal: JournalHandle, exec: string): Model[] {
    const log = journal.entries(), selected = log.find(e => e.type === "selected" && e.exec === exec)?.model as Model | undefined;
    const models = selected ? [selected] : [];
    for (const e of log) {
      const envelope = e.envelope as Envelope | undefined;
      if (e.type !== "forward" || e.dest !== callOf(exec) || envelope?.kind !== "model") continue;
      if (log.some(r => r.type === "forward-delivered" && r.rid2 === e.rid2 && r.reason !== undefined)) continue;
      if (log.some(r => r.type === "forward" && r.dest === e.dest && (r.envelope as Envelope)?.kind === "withdraw" && ((r.envelope as Envelope).body as WithdrawBody)?.rids?.includes(String(e.rid2)))) continue;
      const body = envelope.body as ModelBody;
      if (body.exec && body.exec !== exec) continue;
      models.push({ provider: body.provider, id: body.model });
    }
    for (const e of log) if (e.type === "model-ready" && e.exec === exec && models.some(m => sameModel(m, e.selected as Model))) models.push(e.model as Model);
    return models;
  }
  async function modelControl(journal: JournalHandle, exec: string, event: Record<string, unknown>) {
    if (event.exec !== exec) return;
    return serial(async () => {
      if (event.type === CT.modelUnavailable) {
        await unavailableModel(journal, exec, event.selected as Model, event.actual as Model, String(event.reason));
        return false;
      }
      if (event.type === CT.modelReady && allowedModels(journal, exec).some(m => sameModel(m, event.selected as Model)) &&
        !journal.entries().some(e => e.type === "model-ready" && e.exec === exec && sameModel(e.selected as Model, event.selected as Model)))
        await journal.append("model-ready", { exec, selected: event.selected, model: event.model, virtual: event.virtual === true });
      return !has(journal, "model-unavailable", exec);
    });
  }
  /** The model each execution last answered with (`selected`, then `model-used`), cached per execution. */
  const inUse = new Map<string, string>();
  async function switched(exec: string, journal: JournalHandle, event: Record<string, unknown>) {
    const message = event.message as { role?: string; provider?: string; model?: string } | undefined, provider = message?.provider;
    if (!provider) return;
    let accepted = true;
    await serial(async () => {
      // Evidence of the model in use: the provider and model of each assistant message, recorded when it changes.
      if (message.role === "assistant" && message.model) {
        const name = `${provider}/${message.model}`;
        if (!inUse.has(exec)) {
          const last = journal.entries().findLast(e => (e.type === "selected" || e.type === "model-used") && e.exec === exec)?.model as Model | undefined;
          if (last) inUse.set(exec, `${last.provider}/${last.id}`);
        }
        if (inUse.get(exec) !== name) { await journal.append("model-used", { exec, model: { provider, id: message.model } }); inUse.set(exec, name); }
        const virtual = journal.entries().findLast(e => e.type === "model-ready" && e.exec === exec)?.virtual === true;
        if (!virtual && !allowedModels(journal, exec).some(m => sameModel(m, { provider, id: message.model! }))) {
          const selected = journal.entries().find(e => e.type === "selected" && e.exec === exec)?.model as Model;
          await unavailableModel(journal, exec, selected, { provider, id: message.model }, "child reported an unselected model");
          accepted = false; return;
        }
      }
      // A reserved slot of the provider proves the switch by the provider answering; a reserved slot of a model on the
      // provider the execution already ran on (a switch inside one provider) only by that model answering.
      const reserved = holdings().filter(h => h.exec === exec && h.reserved && !folded().observed.has(`${exec}\n${h.rid}`));
      const target = reserved.find(h => h.pool === provider) ?? (message.role === "assistant" && message.model
        ? reserved.find(h => h.pool.startsWith(`${provider}/`) && answersAs(journal, exec, provider, h.pool.slice(provider.length + 1), message.model!)) : undefined);
      if (target) {
        await orch.append("switch-observed", { exec, rid: target.rid, pool: provider });
        for (const h of holdings().filter(h => h.exec === exec && h.pool !== provider && h.pool !== "memory" && h.rid !== target.rid)) await orch.append("release", { pool: h.pool, slot: h.slot, exec });
      }
    });
    wake();
    return accepted;
  }
  /** Per-execution local provider slot ownership (true for local launches, onError: "local" fallbacks, and holdProviderSlots: true; false for router launches with holdProviderSlots: false). */
  const execHoldsProviderSlot = new Map<string, boolean>();
  function execUsesProviderSlots(journal: JournalHandle, exec: string): boolean {
    const tracked = execHoldsProviderSlot.get(exec);
    if (tracked !== undefined) return tracked;
    const sel = journal.entries().find(e => e.type === "selected" && e.exec === exec);
    if (sel?.router === true) return sel.holdProviderSlots === true;
    return true;
  }
  /** The model an execution last answered with, or was launched on. */
  function modelOf(journal: JournalHandle, exec: string): Model | undefined {
    return journal.entries().findLast(e => (e.type === "selected" || e.type === "model-used") && e.exec === exec)?.model as Model | undefined;
  }
  /** Executions that already reported provider exhaustion to an external router (once per exec+provider). */
  const routerExhaustedReported = new Set<string>();
  /** Record a used-up provider once per window: again only when its probe (or any call after the next try) is refused. */
  async function recordExhausted(provider: string, exec: string, error: string) {
    const routerCfg = settings().router;
    const reportKey = `${exec}\n${provider}`;
    if (routerCfg?.outcomeUrl && !routerExhaustedReported.has(reportKey)) {
      routerExhaustedReported.add(reportKey);
      const call = callOf(exec), wid = address(call).wid, j = journals.get(wid), used = j ? modelOf(j, exec) : undefined;
      reportRouterOutcome(routerCfg, {
        v: 1, callId: call, ...(originOf(wid) ? { sessionId: originOf(wid) } : {}),
        ...(used ? { model: formatModel(used) } : {}), provider, outcome: "exhausted", reasonCode: "quota_exhausted",
      });
    }
    const x = folded().exhausted.get(provider), now = Date.now();
    // While a probe runs, its outcome alone decides: a late refusal of an execution admitted earlier changes nothing.
    if (x && (x.probe ? x.probe !== exec : now < x.nextTry)) return;
    // Once per execution and provider: an execution moved on by failover can find a second provider used up too.
    if (orch.entries().some(e => e.type === "provider-exhausted" && e.exec === exec && e.provider === provider)) return;
    await orch.append("provider-exhausted", { provider, exec, since: x?.since ?? now, nextTry: now + (config.k?.probeMs ?? 900_000), error: error.slice(0, 300) });
  }
  /** Quota refusals in a row per execution, from one provider (pi retries a refused request on its own). */
  const refusals = new Map<string, { provider: string; count: number }>();
  /** A used-up window shows while pi still retries: the second refusal in a row (the first for a probe) finds the
   *  provider used up, and a call launched from a pool switches to the pool's next model at its next request. */
  async function refused(t: CallTicket, exec: string, provider: string, error: string) {
    if (!quotaExhausted(error)) return;
    const last = refusals.get(exec), count = last?.provider === provider ? last.count + 1 : 1;
    refusals.set(exec, { provider, count });
    const probe = folded().exhausted.get(provider)?.probe === exec;
    if (count < (probe ? 1 : QUOTA_REFUSALS)) return;
    await serial(async () => {
      if (has(t.journal, JT.fenced, exec) || current(t.journal, t.callId) !== exec) return;
      await recordExhausted(provider, exec, error);
      await failover(t, exec, provider);
    });
    wake();
  }
  /** Switch a running execution off a used-up provider: to the first model of its pool on another provider that is
   *  neither used up nor full and has no afterMs (such an entry is for calls that waited for a slot), reserving that
   *  slot as a requested switch does. Without one, pi's retries go on and the call waits for the provider once they end. */
  async function failover(t: CallTicket, exec: string, provider: string) {
    if (pendingSwitch(exec)) return;
    const pool = t.journal.entries().findLast(e => e.type === "selected" && e.exec === exec)?.pool as string | undefined, pools = settings().pools;
    if (!pool || !pools?.[pool]) return;
    let models: Model[]; try { models = resolveModel(pool, pools); } catch { return; }
    const agentThinking = agentThinkingOf(t);
    for (const m of models) {
      if (!m.provider || m.provider === provider || m.afterMs !== undefined || unavailable(m.provider) || skipped(pool, m) || modelExcluded(withThinking(m, agentThinking), t.spec.excludeModels)) continue;
      const rid = contentHash([exec, "failover", provider]);
      if (t.journal.entries().some(e => e.type === "forward" && e.rid === rid)) return;
      const probe = folded().exhausted.has(m.provider); // its next try is due (`unavailable` said so): this is its probe
      if (await reserveSwitch(exec, m.provider, m.id, rid)) continue;
      if (probe) await orch.append("provider-probe", { provider: m.provider, exec });
      // Bound to this execution: replayed after it ended, a later execution (which chose its model at launch) refuses it.
      const body: ModelBody = { provider: m.provider, model: m.id, ...(m.thinking ? { thinking: m.thinking } : {}), exec };
      const envelope: Envelope = { to: t.callId, kind: "model", body }, hash = contentHash(envelope);
      const entry = await t.journal.append("forward", { rid, rid2: forwardRid(rid, t.callId.slice(0, t.callId.indexOf("/")), t.key, hash), dest: t.callId, hash, envelope, failover: provider });
      await replayForward(entry);
      return;
    }
  }
  /** Hold a slot of `provider` for a running execution's switch to model `id`, unless it holds one, and a slot of the
   *  model there when it has a limit; the reason (holding nothing new) when either is full. Switching inside a provider
   *  away from a model whose slot it holds also reserves the new model's pool (unlimited without an entry): its
   *  observation releases the old model's slot, which stays held until then. */
  async function reserveSwitch(exec: string, provider: string, id: string, rid: string): Promise<"provider-full" | "model-full" | undefined> {
    const mine = holdings().filter(h => h.exec === exec), mpool = modelPool(provider, id), mlimit = modelLimit(settings().providers, provider, id);
    const holdsProvider = mine.some(h => h.pool === provider);
    const needModel = !mine.some(h => h.pool === mpool) &&
      (mlimit !== undefined || holdsProvider && mine.some(h => h.pool.startsWith(`${provider}/`) && h.pool !== mpool));
    if (holdsProvider && !needModel) return;
    const target = holdings().filter(h => h.pool === provider), mtarget = holdings().filter(h => h.pool === mpool);
    if (!holdsProvider && !capacity({ kind: "provider", holders: target.length, capacity: settings().providers?.[provider]?.slots ?? Infinity })) return "provider-full";
    if (needModel && !capacity({ kind: "provider", holders: mtarget.length, capacity: mlimit ?? Infinity })) return "model-full";
    if (!holdsProvider) {
      let slot = 0; while (target.some(h => h.slot === slot)) slot++;
      await orch.append("hold", { pool: provider, slot, exec, reserved: true, rid });
    }
    if (needModel) {
      let slot = 0; while (mtarget.some(h => h.slot === slot)) slot++;
      await orch.append("hold", { pool: mpool, slot, exec, reserved: true, rid });
    }
  }
  /** Whether an answer of `wire` on `provider` is model `id` of it: the same name, or the model pi reported ready for it. */
  function answersAs(journal: JournalHandle, exec: string, provider: string, id: string, wire: string): boolean {
    return wire === id || journal.entries().some(e => e.type === "model-ready" && e.exec === exec && sameModel(e.selected as Model, { provider, id }) && (e.model as Model)?.id === wire);
  }
  /** An answer from a used-up provider, requested after it was found used up: available again. */
  async function answered(t: CallTicket, exec: string, event: Record<string, unknown>) {
    const message = event.message as { role?: string; provider?: string; stopReason?: string; timestamp?: number; errorMessage?: string } | undefined, provider = message?.provider;
    if (message?.role !== "assistant" || !provider) return;
    if (message.stopReason === "aborted" && message.errorMessage === CT.exhausted) return;
    if (message.stopReason === "error") {
      const err = String(message.errorMessage ?? "");
      const routerCfg = settings().router;
      if (routerCfg?.outcomeUrl && !quotaExhausted(err) && !fatalProviderError(err) && isRateLimitedError(err)) {
        const used = modelOf(t.journal, exec);
        reportRouterOutcome(routerCfg, { v: 1, callId: t.callId, provider, ...(used ? { model: formatModel(used) } : {}), outcome: "rate_limited", reasonCode: "rate_limited" });
      }
      return refused(t, exec, provider, err);
    }
    refusals.delete(exec);
    await serial(async () => {
      const x = folded().exhausted.get(provider);
      if (x && (x.probe === exec || Number(message.timestamp) > x.since)) await orch.append("provider-available", { provider, exec });
    });
    wake();
  }
  function pendingSwitch(exec: string) {
    return holdings().find(h => h.exec === exec && h.reserved && !folded().observed.has(`${exec}\n${h.rid}`));
  }
  /** When each call in environment retries last printed its console line. */
  const spawnConsoleAt = new Map<string, number>();
  /** Serial sections only: record an environment launch failure (before its execution is fenced: recovery after a crash
   *  in between finds an execution that never started, not a loss). */
  async function spawnEnvRecord(t: CallTicket, exec: string, error: unknown) {
    if (!has(t.journal, "spawn-env-failed", exec)) await t.journal.append("spawn-env-failed", { exec, call: t.callId, command: piCommand, error: String(error).slice(0, 300) });
  }
  /** Serial sections only: raise one `environment` alert for the call (a new revision only after an earlier one was
   *  resolved by a launch that worked); one console line at the first failure, then at most one per SPAWN_CONSOLE_MS. */
  async function spawnEnvFailed(t: CallTicket, exec: string, cwd: string, error: unknown) {
    const message = String(error).slice(0, 300), printed = spawnConsoleAt.get(t.callId);
    if (printed === undefined || Date.now() - printed >= SPAWN_CONSOLE_MS) {
      console.error(`durable-subagents: launching ${exec} failed: ${message}; retrying`);
      spawnConsoleAt.set(t.callId, Date.now());
    }
    const id = `environment:${t.callId}`, items = attentionEntries(t.journal.entries(), id), last = items.at(-1)?.item;
    if (last && !t.journal.entries().some(e => e.type === JT.attentionResolved && e.id === id && e.rev === last.rev)) return;
    const pi = piCommand === "pi" ? "`pi` from the orchestrator's PATH (no absolute pi was resolved; set DSA_PI_BIN, or start the orchestrator from an environment whose PATH has pi)"
      : `${piCommand} (DSA_PI_BIN / the PATH the orchestrator started with)`;
    const text = `${worktreeLabel(t.callId)} could not start: ${message}. It runs ${pi} in ${cwd}. ` +
      `The call retries every minute (and at once when the orchestrator restarts); stop it to give up`;
    await t.journal.append(JT.attention, { item: { id, rev: (last?.rev ?? 0) + 1, kind: "environment", text, wid: t.wid, call: t.callId } });
  }
  /** Serial sections only: a launch worked, so the call's open environment alert is resolved. */
  async function spawnEnvResolved(t: CallTicket) {
    spawnConsoleAt.delete(t.callId);
    const id = `environment:${t.callId}`, last = attentionEntries(t.journal.entries(), id).at(-1)?.item;
    if (last && !t.journal.entries().some(e => e.type === JT.attentionResolved && e.id === id && e.rev === last.rev))
      await t.journal.append(JT.attentionResolved, { id, rev: last.rev, resolution: "launched" });
  }
  /** Wait before launching again after an environment failure; a stop, retirement, suspension or shutdown ends it early. */
  async function retryWait(a: Active) {
    const until = Date.now() + (options.spawnRetryMs ?? SPAWN_RETRY_MS);
    while (!interrupted(a) && Date.now() < until)
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, Math.min(until - Date.now(), config.k?.trackerMs ?? 1000)); a.wake = () => { clearTimeout(timer); resolve(); }; });
  }
  // ---- Command calls: no model, slot, usage, hibernation or budget; the process outlives the orchestrator. ----
  const commandTick = () => Math.min(config.k?.trackerMs ?? 1000, 1000);
  /** Attempts whose process table read failed (logged once: a broken observer would otherwise fill the log). */
  const unobserved = new Set<string>();
  const hasStopIntent = (journal: JournalHandle, call: string) => entriesFor(journal, call).some(e => e.type === "stop-intent");
  /** The attempt's known identities (from its latest command-started): the wrapper and, on Windows, the job host that
   *  owns its kernel group (whose descendants are the whole attempt), for scans and fences. */
  const commandKnown = (started: Entry | undefined): ProcInfo[] => {
    if (!started) return [];
    const known: ProcInfo[] = [];
    if (started.start) known.push({ pid: Number(started.pid), ppid: 0, start: String(started.start) });
    const group = started.group as { pid?: unknown; start?: unknown } | undefined;
    if (group && typeof group.start === "string" && group.start)
      known.push({ pid: Number(group.pid), ppid: 0, start: group.start });
    return known;
  };
  /** The processes of an attempt: tagged with its id, the wrapper while it lives, and their live descendants. A scan that
   *  fails transiently is not an empty result (`undefined`): an attempt is never called gone because the observer failed. */
  async function commandProcesses(id: string, known: ProcInfo[], scanOptions: { fresh?: boolean; maxAgeMs?: number } = { fresh: true }): Promise<ProcInfo[] | undefined> {
    try { return (await containment.scan(new Map([[id, known]]), scanOptions)).get(id) ?? []; }
    catch (error) { if (closed) throw error; return undefined; }
  }
  /** The same, for a decision that may not proceed on an unobserved attempt: retried until the table answers (the fence
   *  retries a failed retirement the same way; the orchestrator's exit ends it). */
  async function observedCommandProcesses(id: string, known: ProcInfo[]): Promise<ProcInfo[]> {
    for (;;) {
      const live = await commandProcesses(id, known);
      if (live) { unobserved.delete(id); return live; }
      if (!unobserved.has(id)) { unobserved.add(id); console.error(`durable-subagents: the processes of ${id} could not be observed; retrying`); }
      if (closed) throw shutdownError();
      await delay(commandTick());
    }
  }
  /** End an attempt's whole process tree: on POSIX, SIGTERM with a grace period before the fence; on Windows, directly
   *  through the handle-verified fence (`process.kill` on Windows is an unverified bare-PID TerminateProcess). */
  async function endCommand(id: string, known: ProcInfo[]) {
    let live = await observedCommandProcesses(id, known);
    if (!live.length) return;
    if (!IS_WINDOWS) {
      for (const p of live) {
        if (!p.start || await captureStart(p.pid).catch(() => "") !== p.start) continue;
        try { process.kill(p.pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      const graceUntil = Date.now() + COMMAND_GRACE_MS;
      while (Date.now() < graceUntil) {
        await delay(100);
        live = await observedCommandProcesses(id, known);
        if (!live.length) return;
      }
    }
    for (;;) {
      try { await containment.fence(id, [...known, ...live]); return; }
      catch (error) {
        console.error(`durable-subagents: fence of ${id} failed: ${String(error)}; retrying`);
        if (closed) throw shutdownError();
        await delay(commandTick());
      }
    }
  }
  /** Seal a command call through the normal seal path (forwards, attention, inbox) with the pinned result: a stop or a
   *  recorded timeout of the attempt wins, as they do for agent calls. */
  async function sealCommand(journal: JournalHandle, t: CallTicket, id: string, outcome: { status: CallResult["status"]; error?: string; exitCode?: number | null; signal?: string | null; at?: number }, dir?: string): Promise<CallResult> {
    const call = t.callId, output = dir ? await readTail(join(dir, COMMAND_LOG)) : "";
    const value = await serial(async () => {
      const old = sealed(journal, call);
      if (old) return old;
      if (closed || retiredCall(journal, call)) throw shutdownError();
      const started = entriesFor(journal, call).findLast(e => e.type === COMMAND_STARTED && e.id === id);
      let { status, error } = outcome;
      const limitHit = entriesFor(journal, call).findLast(e => e.type === COMMAND_RESOURCE_LIMIT && e.id === id);
      if (hasStopIntent(journal, call)) { status = "stopped"; error = undefined; }
      else if (entriesFor(journal, call).some(e => e.type === COMMAND_TIMEOUT && e.id === id)) { status = "timeout"; error = `Command timed out after ${t.spec.timeoutMs} ms`; }
      else if (limitHit) { status = "failed"; error = String(limitHit.message ?? "Resource limit exceeded"); }
      const durationMs = started ? Math.max(0, Math.round((outcome.at ?? Date.now()) - started.ts)) : 0;
      const result: CallResult = { ...buildCallResult({ key: t.key, gen: t.gen, status, output, ...(error ? { error } : {}) }),
        data: { exitCode: outcome.exitCode ?? null, signal: outcome.signal ?? null, durationMs }, usage: { input: 0, output: 0, costUsd: 0 } };
      await journal.append(JT.sealed, { call, exec: id, result });
      await retireForwards(journal, call);
      await retireAttention(journal, call);
      await unknownAttention(journal, call);
      return result;
    });
    await collectSealed(call).catch(error => console.error(`durable-subagents: inbox cleanup of ${call} failed: ${String(error)}`));
    wake();
    return value;
  }
  /** Whether a drain holds workflow `wid` now (the engine's hold rule): a held command call does not start. */
  const held = (wid: string) => heldIn(orch.entries())(wid);
  /** Why a command call cannot start attempt `n` now: retired or closed (the run ends), stopped (it seals), held (the
   *  run ends; the engine runs the call again after resume), or undefined. */
  const commandBlocked = (a: Active): "shutdown" | "stopped" | "held" | undefined => {
    const t = a.ticket;
    if (closed || a.suspended || a.retired || retiredCall(t.journal, t.callId)) return "shutdown";
    if (stopped(a)) return "stopped";
    if (held(t.wid)) return "held";
    return undefined;
  };
  /** The writer lock of a command call with `writer: true`, before its first attempt; the reason it stopped waiting. */
  async function commandWriter(a: Active): Promise<"shutdown" | "stopped" | "held" | undefined> {
    const t = a.ticket, root = await roots(t.cwd, "x") ?? await realpath(t.cwd).catch(() => t.cwd);
    for (;;) {
      const blocked = commandBlocked(a); if (blocked) return blocked;
      let signal!: () => void;
      const changed = new Promise<void>(resolve => { signal = resolve; waiters.add(resolve); });
      if (await serial(async () => !commandBlocked(a) && await writerAdmit(a, root))) { waiters.delete(signal); return undefined; }
      a.wake = signal;
      const timer = setTimeout(signal, commandTick());
      try { await changed; } finally { clearTimeout(timer); waiters.delete(signal); }
    }
  }
  /** Record the intent of attempt `n` (the start decision): in one serial step with the checks of commandBlocked, so no
   *  stop, retirement, close or hold slips in between. `a.commandStarting` marks the decision for suspend(). */
  function commandIntent(a: Active, n: number): Promise<Entry | "shutdown" | "stopped" | "held"> {
    const t = a.ticket, journal = t.journal, call = t.callId;
    return serial(async () => {
      const blocked = commandBlocked(a); if (blocked) return blocked;
      const existing = entriesFor(journal, call).findLast(e => e.type === COMMAND_INTENT && e.n === n && !intentWithdrawn(journal, call, String(e.id), e.seq));
      if (existing) return existing;
      a.commandStarting = true;
      return journal.append(COMMAND_INTENT, { call, id: commandId(call, n), n });
    });
  }
  /** Whether a later command-withdrawn voids the intent at `seq` (no process was started for it). */
  const intentWithdrawn = (journal: JournalHandle, call: string, id: string, seq: number) => entriesFor(journal, call).some(e => e.type === COMMAND_WITHDRAWN && e.id === id && e.seq > seq);
  /** Start the attempt whose intent is recorded; records command-started, or command-spawn-failed when it cannot start.
   *  Rechecked synchronously right before the spawn: a stop means no process (the watch seals it stopped), a retirement or the orchestrator's exit
   *  withdraws the intent (nothing started; the next start decides again). `prepared` is the start's staged preparation: when
   *  no process is started it is released (nothing started and the intent is withdrawn or the stop seals it). */
  async function launchCommand(a: Active, id: string, dir: string, prepared?: CommandPrep): Promise<SpawnedCommand | undefined> {
    const t = a.ticket;
    let spawned: SpawnedCommand;
    try {
      if (!(await stat(t.cwd).catch(() => undefined))?.isDirectory()) throw new Error(`cwd ${t.cwd} is not a directory`);
      await rm(join(dir, "exit"), { force: true }); await rm(join(dir, "exit.tmp"), { force: true });
      // The last check is synchronous, right before the spawn (spawnCommand calls it after its own preparation).
      let refused: "stopped" | "withdrawn" | undefined;
      const proceed = () => {
        if (stopped(a)) refused = "stopped";
        else if (closed || a.retired || retiredCall(t.journal, t.callId)) refused = "withdrawn";
        return refused === undefined;
      };
      const limits = mergeLimits(settings().limits, t.spec.limits);
      const result = await spawnCommand({ command: t.spec.command!, cwd: t.cwd, dir, proceed, exec: id,
        ...(limits ? { limits } : {}), ...(prepared ? { prepared } : {}), env: commandEnvironment(home, id, t.callId, t.spec.env) });
      if (!result) {
        if (refused === "withdrawn") await serial(() => t.journal.append(COMMAND_WITHDRAWN, { call: t.callId, id }));
        // Nothing of the attempt exists: what the preparation staged is of no use.
        await prepared?.release().catch(() => {});
        return undefined;
      }
      spawned = result;
    } catch (error) {
      await serial(() => t.journal.append(COMMAND_SPAWN_FAILED, { call: t.callId, id, error: String(error instanceof Error ? error.message : error).slice(0, 300) }));
      return undefined;
    }
    await serial(() => t.journal.append(COMMAND_STARTED, { call: t.callId, id, pid: spawned.pid, start: spawned.start, dir,
      ...(spawned.group ? { group: spawned.group } : {}), ...(spawned.scopeUnit ? { scopeUnit: spawned.scopeUnit } : {}), ...(spawned.uncertain ? { uncertain: spawned.uncertain } : {}) }));
    return spawned;
  }
  /** Run, adopt or settle a command call (see the journal records at the top). One attempt runs at a time; a lost first
   *  attempt of a `rerun: true` call starts once more, only after a scan found none of its processes. A start (the
   *  first attempt or the rerun) waits while the workflow is held: the run ends and the engine runs it after resume. */
  async function executeCommand(a: Active): Promise<CallResult> {
    const t = a.ticket, journal = t.journal, call = t.callId;
    const own = () => entriesFor(journal, call);
    const dirOf = (n: number) => join(callDir(home, t.wid, t.key, t.gen), commandDirName(n));
    const fail = (error: string) => sealCommand(journal, t, commandId(call, 1), { status: "failed", error });
    const latest = () => { const e = own().findLast(e => e.type === COMMAND_INTENT); return e && !intentWithdrawn(journal, call, String(e.id), e.seq) ? e : undefined; };
    /** What an attempt's start decides before its intent: the staged preparation, a blocked start, or a failure of the
     *  preparation itself (which is fail-closed: the attempt cannot start, and it is sealed failed). */
    type Start = { ready: true; prepared?: CommandPrep } | { blocked: "shutdown" | "stopped" | "held" } | { failure: string };
    /** Stage the expensive part of attempt `id`'s start (the Windows owner compilation) *before* the durable intent, under
     *  whatever fence the call already holds (the writer lock): a crash here leaves no `command-intent`, so the attempt is
     *  unambiguously prelaunch -- nothing started, nothing to adopt, nothing to rerun. The preparation is bounded and
     *  cancellable: a stop, retirement, suspension or exit during it ends the compiler, removes what it wrote and is never
     *  recorded as a failure of the attempt (a stop seals stopped; anything else ends the run and the call resumes on
     *  recovery). A preparation that fails for its own reason is fail-closed, as the compilation always was -- but only
     *  while the start is still permitted: once the start was revoked (a stop, a suspension, a retirement or the exit
     *  aborted it), the revocation decides the attempt and a rejection on the way out is never sealed failed. */
    const start = async (a: Active, id: string, dir: string): Promise<Start> => {
      const blocked = commandBlocked(a); if (blocked) return { blocked };
      const env = commandEnvironment(home, id, call, t.spec.env);
      const limits = mergeLimits(settings().limits, t.spec.limits);
      if (limits?.strict) {
        const problem = kernelLimitsSatisfied(limits, probeKernelLimits({ kind: "command", env }));
        if (problem) return { failure: problem };
      }
      let prepared: CommandPrep | undefined;
      try {
        prepared = await prepareStart({ command: t.spec.command!, cwd: t.cwd, dir, exec: id,
          ...(limits ? { limits } : {}), env, signal: a.controller.signal });
      } catch (error) {
        // The revocation is the cause, so it decides the attempt: the rejection cannot be told apart from one the abort
        // produced (a cancelled publication, a compiler this process ended), and sealing it failed would report a failure
        // of an attempt the run is only suspending, retiring or stopping (or that a stop already decided).
        if (!prepareCancelled(error) && !a.controller.signal.aborted) return { failure: String(error instanceof Error ? error.message : error) };
        // Interrupted, and nothing was recorded: a stop decides the attempt, anything else ends this run. Without a blocked
        // state the run is being torn down anyway (a suspension or a retirement), so it is never retried here.
        return { blocked: commandBlocked(a) ?? "shutdown" };
      }
      // An abort that arrived while the last step of the preparation ran: nothing may follow it.
      if (a.controller.signal.aborted) {
        await prepared?.release().catch(() => {});
        return { blocked: commandBlocked(a) ?? "shutdown" };
      }
      return { ready: true, ...(prepared ? { prepared } : {}) };
    };
    /** Start attempt `n`: the staged preparation (before the intent), the intent, then the process; undefined when it did
     *  not start (and the run goes on). */
    const begin = async (n: number): Promise<{ spawned?: SpawnedCommand } | undefined> => {
      const id = commandId(call, n), dir = dirOf(n);
      const staged = await start(a, id, dir);
      if ("blocked" in staged) {
        if (staged.blocked === "stopped") return undefined;
        throw shutdownError();
      }
      if ("failure" in staged) { await sealCommand(journal, t, id, { status: "failed", error: `Command could not start: ${staged.failure}` }); return {}; }
      const intent = await commandIntent(a, n);
      if (intent === "stopped") { await staged.prepared?.release().catch(() => {}); return undefined; }
      if (intent === "shutdown" || intent === "held") { await staged.prepared?.release().catch(() => {}); throw shutdownError(); }
      return { spawned: await launchCommand(a, String(intent.id), dir, staged.prepared) };
    };
    let spawned: SpawnedCommand | undefined;
    for (;;) {
      const old = sealed(journal, call); if (old) return old;
      if (closed || a.retired || retiredCall(journal, call)) {
        if (!closed) { const intent = latest(); if (intent) await endCommand(String(intent.id), commandKnown(own().findLast(e => e.type === COMMAND_STARTED && e.id === intent.id))); }
        throw shutdownError();
      }
      let intent = latest();
      if (!intent) {
        if (t.refusal !== undefined) return fail(t.refusal);
        const n = Math.max(1, ...own().filter(e => e.type === COMMAND_INTENT).map(e => Number(e.n)));
        if (stopped(a)) return sealCommand(journal, t, commandId(call, n), { status: "stopped" });
        if (t.spec.writer === true) {
          const blocked = await commandWriter(a);
          if (blocked === "stopped") continue;
          if (blocked) throw shutdownError();
        }
        spawned = (await begin(n))?.spawned;
        continue;
      }
      const id = String(intent.id), n = Number(intent.n), dir = dirOf(n);
      const failed = own().find(e => e.type === COMMAND_SPAWN_FAILED && e.id === id);
      if (failed) return sealCommand(journal, t, id, { status: "failed", error: `Command could not start: ${String(failed.error)}` });
      const outcome = await watchCommand(a, id, dir, intent, spawned);
      spawned = undefined;
      if (outcome !== "lost") return outcome;
      if (n === 1 && t.spec.rerun === true) {
        // The scan found no process of the first attempt: start it once more (attempt 2 never reruns), a new start.
        if (!own().some(e => e.type === COMMAND_INTENT && e.n === 2)) { spawned = (await begin(2))?.spawned; continue; }
      }
      return sealCommand(journal, t, id, { status: "unknown", error: "Command ended without an exit record" }, dir);
    }
  }
  /** Watch one attempt until it has an outcome: its exit record, a stop, its deadline, or its loss (no exit record and
   *  no process left). The orchestrator's exit ends the watch without touching the process (ExecutorShutdown). */
  async function watchCommand(a: Active, id: string, dir: string, intent: Entry, spawned?: SpawnedCommand): Promise<CallResult | "lost"> {
    const t = a.ticket, journal = t.journal, call = t.callId;
    let watcher: FSWatcher | undefined;
    try { watcher = watch(dir, () => a.wake()); watcher.on("error", () => watcher?.close()); } catch { watcher = undefined; }
    void spawned?.exited.then(() => a.wake());
    const readExit = async (): Promise<{ status: number; at: number } | undefined> => {
      try { return await readCommandExit(dir); }
      catch (error) {
        if (isWin && isWinSharingError(error)) return undefined;
        throw error;
      }
    };
    const monitor = new ResourceMonitor(mergeLimits(settings().limits, t.spec.limits));
    const settleExit = async (exit: { status: number; at: number }, known: ProcInfo[], deadline: number | undefined, scopeUnit?: string): Promise<CallResult> => {
      // Processes the command left behind (background ones included) end with it, as a call's processes always do.
      if (!closed) await endCommand(id, known);
      if (exit.status !== 0 && !entriesFor(journal, call).some(e => e.type === COMMAND_RESOURCE_LIMIT && e.id === id)) {
        const lim = mergeLimits(settings().limits, t.spec.limits);
        const winHit = IS_WINDOWS ? await readJobLimitExceeded(dir) : undefined;
        if (winHit) {
          const peakMb = Math.round((winHit.peakBytes / (1024 * 1024)) * 10) / 10;
          const message = `Resource limit exceeded: killed by Windows Job Object ${winHit.kind} limit (memoryMb limit: ${lim?.memoryMb ?? "?"} MiB${peakMb > 0 ? `, peak ${peakMb} MiB` : ""})`;
          await serial(async () => {
            if (!entriesFor(journal, call).some(e => e.type === COMMAND_RESOURCE_LIMIT && e.id === id))
              await journal.append(COMMAND_RESOURCE_LIMIT, { call, id, kind: winHit.kind, limit: lim?.memoryMb, peak: peakMb, message });
          });
        } else if (scopeUnit && await checkLinuxScopeOom(scopeUnit)) {
          const message = `Resource limit exceeded: killed by Linux cgroup OOM (memoryMb limit: ${lim?.memoryMb ?? "?"} MiB)`;
          await serial(async () => {
            if (!entriesFor(journal, call).some(e => e.type === COMMAND_RESOURCE_LIMIT && e.id === id))
              await journal.append(COMMAND_RESOURCE_LIMIT, { call, id, kind: "memory", limit: lim?.memoryMb, message });
          });
        }
      }
      // An exit after the deadline (seen late: the orchestrator was down) is a timeout, with the record's data.
      const late = deadline !== undefined && exit.at > deadline;
      return await sealCommand(journal, t, id, { status: late ? "timeout" : exit.status === 0 ? "ok" : "failed", ...exitResult(exit.status),
        ...(late ? { error: `Command timed out after ${t.spec.timeoutMs} ms` } : {}), at: exit.at }, dir);
    };
    try {
      for (;;) {
        const started = entriesFor(journal, call).findLast(e => e.type === COMMAND_STARTED && e.id === id), known = commandKnown(started);
        const scopeUnit = typeof started?.scopeUnit === "string" ? started.scopeUnit : undefined;
        // The timeout is wall clock from the start (command-started, else the intent: a crash before the started record),
        // downtime included.
        const deadline = t.spec.timeoutMs !== undefined ? (started ?? intent).ts + t.spec.timeoutMs : undefined;
        const exit = await readExit();
        if (exit) return await settleExit(exit, known, deadline, scopeUnit);
        if (closed) throw shutdownError();
        if (a.retired || retiredCall(journal, call)) { await endCommand(id, known); throw shutdownError(); }
        if (hasStopIntent(journal, call)) { await endCommand(id, known); return await sealCommand(journal, t, id, { status: "stopped" }, dir); }
        if (deadline !== undefined && Date.now() >= deadline || entriesFor(journal, call).some(e => e.type === COMMAND_TIMEOUT && e.id === id)) {
          await serial(async () => { if (!entriesFor(journal, call).some(e => e.type === COMMAND_TIMEOUT && e.id === id)) await journal.append(COMMAND_TIMEOUT, { call, id }); });
          await endCommand(id, known);
          return await sealCommand(journal, t, id, { status: "timeout" }, dir);
        }
        const priorLimit = entriesFor(journal, call).findLast(e => e.type === COMMAND_RESOURCE_LIMIT && e.id === id);
        if (priorLimit) {
          await endCommand(id, known);
          return await sealCommand(journal, t, id, { status: "failed", error: String(priorLimit.message ?? "Resource limit exceeded") }, dir);
        }
        const limits = mergeLimits(settings().limits, t.spec.limits);
        const observedStart = started?.start ? await captureStart(Number(started.pid)).catch(() => "") : "";
        const wrapper = !!started?.start && (IS_WINDOWS ? sameCreation(observedStart, String(started.start)) : observedStart === started.start);
        // A failed observation is not a loss: the attempt stays tracked and is watched again (never started over).
        const live = wrapper
          ? (limits ? await commandProcesses(id, known, { maxAgeMs: commandTick() }) : undefined)
          : await commandProcesses(id, known);
        if (limits && live && live.length) {
          monitor.setLimits(limits);
          const overhead = new Set(known.map(p => p.pid));
          const { violation } = monitor.sample(live, performance.now(), overhead);
          if (violation) {
            const byPid = new Map(live.map(p => [p.pid, p]));
            const ctl = new AbortController();
            const timer = setTimeout(() => ctl.abort(), 500);
            let top: TopProcess[] = violation.top;
            try {
              top = await Promise.all(violation.top.map(async item => {
                const p = byPid.get(item.pid);
                const scanned = p ? scannedCommand(p) : undefined;
                const cmd = scanned !== undefined ? scanned : await commandLine(item.pid, ctl.signal).catch(() => "");
                return cmd ? { ...item, command: cmd } : item;
              }));
            } finally { clearTimeout(timer); }
            const message = formatResourceViolation({ ...violation, top });
            await serial(async () => {
              if (!entriesFor(journal, call).some(e => e.type === COMMAND_RESOURCE_LIMIT && e.id === id)) {
                await journal.append(COMMAND_RESOURCE_LIMIT, { call, id, kind: violation.kind, limit: violation.limit,
                  observed: violation.observed, peak: violation.peak, processes: violation.processes, top, message });
              }
            });
            await endCommand(id, known);
            return await sealCommand(journal, t, id, { status: "failed", error: message }, dir);
          }
        }
        if (!wrapper && live !== undefined && !live.length) {
          // The wrapper may have written its record just before it ended (or a Windows scanner may briefly hold it).
          const late = await readExit();
          if (late) return await settleExit(late, known, deadline, scopeUnit);
          if (scopeUnit && await checkLinuxScopeOom(scopeUnit)) {
            const message = `Resource limit exceeded: killed by Linux cgroup OOM (memoryMb limit: ${limits?.memoryMb ?? "?"} MiB)`;
            await serial(async () => {
              if (!entriesFor(journal, call).some(e => e.type === COMMAND_RESOURCE_LIMIT && e.id === id))
                await journal.append(COMMAND_RESOURCE_LIMIT, { call, id, kind: "memory", limit: limits?.memoryMb, message });
            });
            return await sealCommand(journal, t, id, { status: "failed", error: message }, dir);
          }
          return "lost";
        }
        const wait = Math.max(1, Math.min(commandTick(), deadline !== undefined ? deadline - Date.now() : Infinity));
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, wait); a.wake = () => { clearTimeout(timer); resolve(); }; });
      }
    } finally { watcher?.close(); }
  }
  async function execute(a: Active): Promise<CallResult> {
    if (isCommandCall(a.ticket.spec)) return executeCommand(a);
    const t = a.ticket, journal = t.journal;
    const session = callSession(home, t.wid, t.key, t.gen), dir = callDir(home, t.wid, t.key, t.gen);
    const makeResult = (status: CallResult["status"], output = "", error?: string) => buildCallResult({ key: t.key, gen: t.gen, status, output, ...(error ? { error } : {}) });
    let cwd = t.cwd, writer: string | undefined;
    if (sealed(journal, t.callId)) { const result = sealed(journal, t.callId)!; await effects.afterSeal(t, result); return result; }
    // EX2: an exact call runs on the origin's model. The admission refuses the fanout forms; a script that names a
    // model in an exact call is refused here (before the call is rebuilt as a fork).
    if (t.spec.context === "exact" && t.spec.model !== undefined) {
      const exec = current(journal, t.callId) ?? `${t.callId}#1.1`;
      if (!current(journal, t.callId)) await serial(() => journal.append(JT.exec, { call: t.callId, exec }));
      await fence(journal, exec, { park: a });
      return finish(journal, t.callId, exec, makeResult("failed", "", 'context "exact" runs on the origin model; remove model'));
    }
    // EX2, EX5: the exactness of the call is decided once and recorded: a rebuilt call never retries exact later.
    const exact = await exactMode(t);
    if (exact) {
      t.exactMode = exact;
      if (exact.mode === "rebuilt") t.spec = { ...t.spec, context: "fork" };
    }
    // A call that cannot run (CallTicket.refusal, freezePaths, or failed preparation) is sealed failed without a child.
    const checkFrozen = async (paths: string[]) => {
      if (!isWriterCall(t)) return undefined;
      const list = settings().freezePaths;
      if (!list?.length) return undefined;
      for (const p of paths) {
        const hit = await matchedFreezePath(p, list);
        if (hit !== undefined) return hit;
      }
      return undefined;
    };
    const plannedWorktreePath = (): string | undefined => {
      if (t.spec.isolation !== "worktree") return undefined;
      const existing = worktreePath(t.journal, t.callId);
      if (existing) return existing;
      try {
        checkKey(t.key);
        return resolve(t.cwd, ".dsa", t.wid, keyDir(t.key));
      } catch {
        return undefined;
      }
    };
    let unprepared = t.refusal;
    if (unprepared === undefined) {
      const targets = [t.cwd];
      const plannedWt = plannedWorktreePath();
      if (plannedWt) targets.push(plannedWt);
      const frozen = await checkFrozen(targets);
      if (frozen !== undefined) { unprepared = `frozen-path:${frozen}`; a.refused = true; }
    }
    if (unprepared === undefined) try {
      await continueSession(home, t, session);
      cwd = (await effects.prepare(t, { sessionPath: session })).cwd;
      if (cwd !== t.cwd) {
        const frozenAfter = await checkFrozen([cwd]);
        if (frozenAfter !== undefined) { unprepared = `frozen-path:${frozenAfter}`; a.refused = true; }
      }
    } catch (error) { unprepared = String(error); }
    if (unprepared !== undefined) {
      const exec = current(journal, t.callId) ?? `${t.callId}#1.1`;
      if (!current(journal, t.callId)) await serial(() => journal.append(JT.exec, { call: t.callId, exec }));
      await fence(journal, exec, { park: a });
      return finish(journal, t.callId, exec, makeResult("failed", "", unprepared));
    }
    for (;;) {
      const old = sealed(journal, t.callId); if (old) return old;
      if (closed || a.suspended || a.retired || journal.entries().some(e => e.type === "retired" && e.call === t.callId)) throw shutdownError();
      let exec = current(journal, t.callId);
      let entries = await readCall(journal, t.callId);
      let dangling: string[] = [];
      let bound: Entry | undefined;
      // D3: a bound answer is settled by its receipt in the session, or by one durable `answer-settled{rid2}` when the
      // session closed its question revision without it (the child took that answer, or superseded the question, before
      // it was fenced): the resume never waits for a receipt the child would not give.
      const answerSettled = (u: Entry, session: readonly SessionEntry[]) => session.some(e => receiptId(e) === u.rid2) ||
        journal.entries().some(e => e.type === "answer-settled" && e.call === t.callId && e.rid2 === u.rid2);
      const settleClosed = async (u: Entry | undefined, session: readonly SessionEntry[]) => {
        if (!u || answerSettled(u, session)) return;
        const d = digestOf(t.callId, session), key = answerKey(u.qid, u.rev);
        // D6: a newer revision of the question (the child asked it again, a steer having ended the ask, before the fence)
        // closes the bound one too: the child would refuse it as stale.
        const reason = d.answered.has(key) ? "answered-in-session" : d.superseded.has(key) ? "superseded-in-session" :
          d.questions.some(q => q.qid === u.qid && q.rev > Number(u.rev)) ? "newer-revision" : undefined;
        if (!reason) return;
        await serial(async () => {
          if (!journal.entries().some(e => e.type === "answer-settled" && e.call === t.callId && e.rid2 === u.rid2))
            await journal.append("answer-settled", { call: t.callId, rid2: u.rid2, qid: u.qid, rev: u.rev, reason });
        });
      };
      const sleeping = hibernation(journal, t.callId);
      if (exec && sleeping?.exec === exec) {
        await fence(journal, exec, { park: a }); await release(exec);
        await adoptAnswer(journal, t.callId, sleeping);
        for (;;) {
          if (interrupted(a) || has(journal, "timeout-intent", exec) || t.spec.timeoutMs !== undefined && activeTotal(journal.entries(), t.callId) >= t.spec.timeoutMs) break;
          if (reached(totalUsage(journal.entries(), t.callId), t.spec.budget) || reached(totalUsage(journal.entries()), effectiveWorkflowBudget(t)))
            return finish(journal, t.callId, exec, makeResult("budget"));
          bound = boundAnswer(journal.entries(), sleeping);
          if (bound) break;
          await new Promise<void>(resolve => { const timer = setTimeout(resolve, config.k?.trackerMs ?? 1000); a.wake = () => { clearTimeout(timer); resolve(); }; });
        }
      }
      const pendingAnswer = journal.entries().findLast(e => e.type === "answer-bound" && e.call === t.callId);
      await settleClosed(pendingAnswer, entries);
      if (!bound && pendingAnswer && !answerSettled(pendingAnswer, entries)) bound = pendingAnswer;
      if (exec) {
        await fence(journal, exec, { park: a });
        entries = await readCall(journal, t.callId);
        await serial(() => repairConsumedAnswers(journal, t.callId, entries));
        await questions(t, entries);
        bound ??= journal.entries().findLast(e => e.type === "answer-bound" && e.call === t.callId && e.reason === "answered-in-session");
        // A binding excuses only the execution it was bound to (the asker it ended) and the first launch after it while
        // that launch never started a child. Every later or started execution is judged by its own evidence, so a
        // child that dies before writing its exec marker counts toward lossBound instead of relaunching forever.
        if (bound) {
          const all = journal.entries(), execSeq = all.find(r => r.type === JT.exec && r.exec === exec)!.seq;
          const firstAfter = !all.some(r => r.type === JT.exec && r.call === t.callId && r.seq > bound!.seq && r.seq < execSeq);
          if (!(bound.seq > execSeq || firstAfter && !has(journal, "tracked", exec) &&
            !digestOf(t.callId, entries).execAt.has(exec))) bound = undefined;
        }
        if (bound) await release(exec);
        // D6: after the fence the session is final. A bound answer it closed (answered, superseded, or re-asked as a newer
        // revision) is settled; if the session still has an open question of this call, the call does not launch: it
        // hibernates again on that question (its attention is open, so the parent is asked), and resumes only on a new
        // binding. Otherwise it launches with the plain continue. Each step is idempotent across a crash between them.
        if (bound) {
          await settleClosed(bound, entries);
          const asking = answerSettled(bound, entries) ? digestOpenQuestion(entries, digestOf(t.callId, entries)) : undefined;
          if (asking && !journal.entries().some(e => e.type === "hibernated" && e.call === t.callId && e.seq > bound!.seq)) {
            await serial(() => journal.append("hibernated", { call: t.callId, exec, qid: asking.qid, rev: asking.rev, reason: "rebound-settled" }));
            continue;
          }
        }
        await recordUsage(t, sessionUsage(entries, t.callId));
        const ev = evidence(entries, exec); dangling = ev.dangling;
        // EX4: the request was not sent (another provider/model/api): the call fails with the mismatch.
        const mismatch = entries.findLast(e => e.type === "custom" && e.customType === CT.exactMismatch && e.data?.exec === exec)?.data;
        if (mismatch) return finish(journal, t.callId, exec, makeResult("failed", "", String(mismatch.error ?? "exact-mismatch")));
        // EX5: the transport never offered the payload hook: the call is rebuilt as a fork and runs again.
        const rebuilt = entries.findLast(e => e.type === "custom" && e.customType === CT.exactRebuilt && e.data?.exec === exec)?.data;
        if (rebuilt && t.exactMode?.mode === "exact") {
          const reason = String(rebuilt.reason ?? "no-payload-hook") as ExactReason;
          await serial(() => journal.append("exact-mode", { call: t.callId, mode: "rebuilt", reason }));
          t.exactMode = { mode: "rebuilt", reason };
          t.spec = { ...t.spec, context: "fork" };
          // The fork branch is published for the rebuilt call; a session the exact child already wrote keeps its own
          // context (the publication would conflict with it).
          await serial(async () => { await effects.prepare(t, { sessionPath: session }).catch(() => undefined); });
          await fence(journal, exec, { park: a });
          continue;
        }
        if (closed || a.suspended || a.retired) throw shutdownError();
        if (stopped(a)) return finish(journal, t.callId, exec, makeResult("stopped"));
        if (has(journal, "timeout-intent", exec) || t.spec.timeoutMs !== undefined && activeTotal(journal.entries(), t.callId) >= t.spec.timeoutMs)
          return finish(journal, t.callId, exec, makeResult("timeout"));
        if (ev.budget || reached(totalUsage(journal.entries(), t.callId), t.spec.budget)) return finish(journal, t.callId, exec, makeResult("budget"));
        const limitHit = entriesOf(journal, "resource-limit", exec).at(-1);
        if (limitHit) return finish(journal, t.callId, exec, makeResult("failed", "", String(limitHit.message ?? "Resource limit exceeded")));
        const textFailure = entries.findLast(e => e.type === "custom" && e.customType === CT.exhausted && e.data?.exec === exec)?.data;
        if (textFailure) {
          const provider = String(textFailure.provider), text = String(textFailure.text).slice(0, 200);
          await serial(() => recordExhausted(provider, exec!, text));
          const pool = entriesOf(journal, "selected", exec).at(-1)?.pool as string | undefined;
          const pools = settings().pools;
          let alternatives: Model[] = [];
          if (pool && pools?.[pool]) {
            const agentThinking = agentThinkingOf(t);
            try { alternatives = resolveModel(pool, pools).filter(m => m.provider !== provider &&
              !unavailable(m.provider) && !failedModel(modelFailures(journal, t.callId), m) && !modelExcluded(withThinking(m, agentThinking), t.spec.excludeModels)); }
            catch (error) { return finish(journal, t.callId, exec, makeResult("failed", "", `${new PoolUnresolved(pool, error).message} (the provider answered with its quota notice: ${text})`)); }
          }
          const routerFailover = !!settings().router && entries.filter(e => e.type === "custom" && e.customType === CT.exhausted).length < (config.k?.lossBound ?? 5);
          if (!alternatives.length && !routerFailover) return finish(journal, t.callId, exec, makeResult("failed", "", `model-unavailable: ${text}`));
          await release(exec);
        }
        for (const e of entries) if (e.customType === CT.modelUnavailable && e.data?.exec === exec)
          await modelControl(journal, exec, { type: CT.modelUnavailable, ...e.data });
        const modelFailure = entriesOf(journal, "model-unavailable", exec).at(-1);
        if (modelFailure) {
          const selected = entriesOf(journal, "selected", exec).at(-1);
          if (!selected?.pool) return finish(journal, t.callId, exec, makeResult("failed", "", `model-unavailable: ${String(modelFailure.reason)}`));
          await release(exec);
        }
        // A child that never started (its launch failed for a reason of the environment) lost nothing: launch again.
        if (!bound && !modelFailure && !textFailure && !has(journal, "spawn-env-failed", exec)) {
        // P28: an execution cut off while its only unfinished tool call is the open question's `ask` (before it
        // hibernated) was waiting, not working: it hibernates now and resumes with the answer, like a planned
        // hibernation; it is neither a loss nor, for `once`, an unknown outcome.
        const asking = openQuestion(entries);
        const segment = entries.findLastIndex(e => e.type === "custom" && e.customType === CT.exec && e.data?.exec === exec);
        const ownQuestion = !!asking && segment >= 0 && entries.slice(segment + 1).some(e => e.customType === CT.question && e.data?.qid === asking.qid);
        if (asking && ownQuestion && dangling.length && dangling.every(d => d.startsWith("ask (")) && hibernation(journal, t.callId)?.exec !== exec) {
          await serial(() => journal.append("hibernated", { call: t.callId, exec, qid: asking.qid, rev: asking.rev }));
          continue;
        }
        if (ev.report) return finish(journal, t.callId, exec, buildCallResult({ key: t.key, gen: t.gen, status: ev.report.outcome as "ok" | "failed", output: ev.text, usage: ev.usage,
          ...(Object.hasOwn(ev.report, "data") ? { report: { data: ev.report.data } } : {}), ...(Array.isArray(ev.report.artifacts) ? { artifacts: ev.report.artifacts as string[] } : {}) }));
        if (t.spec.schema === undefined && has(journal, "settled", exec) && ev.text)
          return finish(journal, t.callId, exec, { ...makeResult("ok", ev.text), usage: ev.usage });
        if (t.spec.once && dangling.length) return finish(journal, t.callId, exec, makeResult("unknown", "", `Unknown tool outcomes: ${dangling.join(", ")}`));
        if (has(journal, "settled", exec) && !ev.text && ev.error && fatalProviderError(ev.error))
          return finish(journal, t.callId, exec, makeResult("failed", "", `Provider error: ${ev.error}`));
        // A refusal of the content is deterministic: the same request is refused again, so it is reported, not retried.
        if (has(journal, "settled", exec) && !ev.text && ev.error && refusedByProvider(ev.error))
          return finish(journal, t.callId, exec, makeResult("failed", "", `Refused by the provider (not retried): ${ev.error.slice(0, 500)}`));
        // A used-up usage window is no loss: the provider is avoided until a probe finds it accepting requests again,
        // and the call goes on with the pool's next model, or waits for that provider.
        const exhausted = has(journal, "settled", exec) && !ev.text && ev.error && quotaExhausted(ev.error) ? modelOf(journal, exec)?.provider : undefined;
        if (exhausted) await serial(() => recordExhausted(exhausted, exec!, ev.error!));
        else await serial(async () => {
          if (!has(journal, "loss", exec!)) await journal.append("loss", { exec });
          await skipLostCandidate(journal, orch, exec!);
        });
        const losses = journal.entries().filter(e => e.type === "loss" && String(e.exec).startsWith(`${t.callId}#`)).length;
        if (losses >= (config.k?.lossBound ?? 5)) return finish(journal, t.callId, exec, makeResult("failed", "", `lost ×${losses}${ev.error ? `; last error: ${ev.error.slice(0, 300)}` : ""}`));
        await release(exec);
        }
      }
      const previous = exec;
      const epoch = previous ? Number(previous.split(".").at(-1)) + 1 : 1;
      exec = `${t.callId}#1.${epoch}`;
      await serial(() => journal.append(JT.exec, { exec, call: t.callId }));
      if (interrupted(a)) { await fence(journal, exec, { park: a }); return finish(journal, t.callId, exec, makeResult("stopped")); }
      if (await serial(() => workflowReached(t))) { await fence(journal, exec, { park: a }); return finish(journal, t.callId, exec, makeResult("failed", "", "workflow budget reached")); }
      const effectiveLimits = () => mergeLimits(settings().limits, t.spec.limits);
      const launchLimits = effectiveLimits();
      if (launchLimits?.strict) {
        const problem = kernelLimitsSatisfied(launchLimits, probeKernelLimits({ kind: "agent" }));
        if (problem) { await fence(journal, exec, { park: a }); return finish(journal, t.callId, exec, makeResult("failed", "", problem)); }
      }
      let decision: Awaited<ReturnType<typeof acquire>>;
      try {
        decision = await acquire(a, exec, () => launchModel(t, entries, previous), { entries, previous, resumedFromAnswer: !!bound }, writer ??= await writerRoot(t, cwd));
      } catch (error) {
        await fence(journal, exec, { park: a }); return finish(journal, t.callId, exec, makeResult("failed", "", error instanceof PoolUnresolved || error instanceof ModelUnavailable ? error.message : String(error)));
      }
      const model = decision.model;
      if (!model || interrupted(a)) {
        await fence(journal, exec, { park: a });
        return finish(journal, t.callId, exec, !interrupted(a) ? makeResult("failed", "", "workflow budget reached") : makeResult("stopped"));
      }
      const frozenAtLaunch = await checkFrozen(cwd === t.cwd ? [t.cwd] : [t.cwd, cwd]);
      if (frozenAtLaunch !== undefined) {
        a.refused = true;
        await release(exec);
        await fence(journal, exec, { park: a });
        return finish(journal, t.callId, exec, makeResult("failed", "", `frozen-path:${frozenAtLaunch}`));
      }
      await mkdir(dir, { recursive: true });
      const prompt = join(dir, "system.txt"), schema = join(dir, "schema.json");
      // These are derived launch inputs, reconstructed from the pinned ticket after a crash.
      await writeFile(prompt, `${t.agent.body}\n\n${CHILD_LIFECYCLE_NOTE}`);
      if (t.spec.schema !== undefined) await writeFile(schema, JSON.stringify(t.spec.schema));
      const sender = await outbox;
      if (bound) await serial(async () => {
        if (!journal.entries().some(e => e.type === "resumed" && e.call === t.callId && e.rid === bound!.rid)) await journal.append("resumed", { call: t.callId, rid: bound!.rid, exec });
      });
      // The answer uses its stable forwarded identity across every recovery incarnation.
      const unresolved = journal.entries().findLast(e => e.type === "answer-bound" && e.call === t.callId);
      // D3: the child takes one answer per question revision; a bound answer to one the session already closed (answered
      // or superseded) is settled durably instead of sent (it would be dropped), and the execution continues.
      await settleClosed(unresolved, entries);
      const receipt = unresolved && answerSettled(unresolved, entries);
      const openingRid = t.opening && contentHash([t.opening.rid, "dispatch"]);
      const openingReceived = openingRid && entries.some(e => receiptId(e) === openingRid);
      // The task has one identity: the dispatch of the call's first execution. A later execution continues only once
      // the session holds that task; an execution interrupted before its child received it (still waiting for a
      // provider slot, say) leaves a session without a task, and "continue" would ask a fresh model to guess.
      const taskRid = contentHash([`${t.callId}#1.1`, "dispatch"]);
      const taskReceived = !openingRid && entries.some(e => receiptId(e) === taskRid);
      if (openingRid && !openingReceived) await sender.send(t.callId, "task", { message: t.opening!.message }, undefined, { rid: openingRid });
      else if (!openingRid && !taskReceived) await sender.send(t.callId, "task", { message: t.spec.task }, undefined, { rid: taskRid });
      else if (unresolved && !receipt) await sender.send(t.callId, "continue", { message: String(unresolved.message), ...(Array.isArray(unresolved.superseded) ? { superseded: unresolved.superseded } : {}) },
        { qid: String(unresolved.qid), rev: Number(unresolved.rev) }, { rid: String(unresolved.rid2) });
      else if (previous) {
        // After launches that failed for a reason of the environment, no child received their dispatches: the first
        // execution of that run of failures keeps its dispatch (rid and content), so one is pending, not one per retry.
        const chain = envFailedChain(journal, t.callId, previous);
        const prior = chain && sender.recorded(contentHash([chain.first, "dispatch"]));
        if (prior) await sender.send(t.callId, prior.kind, prior.body, prior.cond, { rid: prior.rid });
        else await sender.send(t.callId, "continue", { message: continueMessage(chain?.before ? evidence(entries, chain.before).dangling : dangling) }, undefined,
          { rid: contentHash([chain?.first ?? exec, "dispatch"]) });
      }
      else await sender.send(t.callId, "task", { message: t.opening?.message ?? t.spec.task }, undefined, { rid: contentHash([exec, "dispatch"]) });
      await launchGate(a, exec, "child");
      if (interrupted(a)) { await fence(journal, exec, { park: a }); return finish(journal, t.callId, exec, makeResult("stopped")); }
      const patterns = exhaustedPatterns(settings().providers);
      // EX3: an exact child splices the pinned capture; its tools are the call's allow-list (EX4).
      const exactTools = t.exactMode?.mode === "exact" ? [...new Set([...(t.spec.tools ?? t.agent.tools ?? DEFAULT_TOOLS),
        ...(t.spec.schema === undefined ? ["ask"] : ["ask", "report"])])] : undefined;
      let child: Spawned;
      // The child's environment: the orchestrator's node follows binDir, so a `#!/usr/bin/env node` pi still runs under a
      // PATH without node (a service's). execTarget resolves a bare `pi` on this PATH too, not on the orchestrator's: the
      // shim it must run may be the call's own.
      const childEnv: Record<string, string> = { ...(decision.env ?? {}), DSA_HOME: home, PATH: [binDir(home), dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter), DSA_EXEC: exec, DSA_CALL: t.callId, DSA_INBOX: inbox(t.callId), DSA_JOURNAL: journal.path, DSA_ASK_REQUIRE_DECISION: String(config.askRequireDecision ?? false), ...(Object.keys(patterns).length ? { DSA_EXHAUSTED_PATTERNS: JSON.stringify(patterns) } : {}), ...(t.spec.schema !== undefined ? { DSA_SCHEMA: schema } : {}), ...(t.spec.budget ? { DSA_BUDGET: JSON.stringify(t.spec.budget) } : {}), ...(model.provider && model.id ? { DSA_MODEL: `${model.provider}/${model.id}` } : {}), ...(exactTools && t.exactCapture ? { DSA_EXACT_CAPTURE: t.exactCapture.path, DSA_EXACT_TOOLS: JSON.stringify(exactTools) } : {}) };
      let scopeUnit: string | undefined;
      const fullChildEnv: NodeJS.ProcessEnv = { ...process.env, ...childEnv };
      try {
        const target = execTarget(piCommand, [...buildPiArgs(t.agent, t.spec, { sessionPath: session, systemPromptPath: prompt, continuation: decision.continuation, controlTools: t.spec.schema === undefined ? ["ask"] : ["ask", "report"], ...(model.id ? { model } : {}), ...(t.exactMode?.mode === "exact" ? { thinking: (await readPinnedCapture(t.exactCapture?.path))?.thinking ?? false } : {}) }), "-e", extension], { env: childEnv });
        const wrapped = launchLimits && process.platform === "linux"
          ? wrapLinuxScope(exec, target.command, target.args, launchLimits, probeKernelLimits({ platform: "linux", env: fullChildEnv, kind: "agent" }))
          : { command: target.command, args: target.args };
        scopeUnit = wrapped.unit;
        child = await containment.spawn({ exec, command: wrapped.command, args: wrapped.args, cwd, env: childEnv, ...(target.verbatim && !wrapped.unit ? { windowsVerbatimArguments: true } : {}) });
      } catch (error) {
        const environment = environmentSpawnError(error);
        if (environment) await serial(() => spawnEnvRecord(t, exec!, error));
        await fence(journal, exec, { park: a }); a.live = undefined;
        if (!environment) return finish(journal, t.callId, exec, makeResult("failed", "", `Spawn failed: ${String(error)}`));
        await release(exec);
        await serial(() => spawnEnvFailed(t, exec!, cwd, error));
        await retryWait(a);
        continue;
      }
      await serial(() => spawnEnvResolved(t));
      // EX6: the age of the pinned capture at the launch of this execution.
      if (t.exactMode && t.exactCapture) await serial(() => journal.append("exact-launch", { call: t.callId, exec, ageMs: Math.max(0, Date.now() - t.exactCapture!.facts.at) }));
      try {
        // EX1: retain the direct identity even if pi exited before start capture; otherwise a surviving grandchild
        // could become the first tracked process and be mistaken for pi on a recovery fence.
        if (child.pid > 0) await serial(async () => {
          await journal.append("tracked", { exec, pid: child.pid, start: child.start, child: true });
        });
        await track(journal, exec, [{ pid: child.pid, start: child.start, ppid: process.pid }]);
        await observeExecution({ home, config, ticket: t, exec, child, serial, read: () => readCall(journal, t.callId),
          setWake: fn => { a.wake = fn; }, interrupted: () => !!interrupted(a),
          track: () => track(journal, exec!), fence: async () => { await fence(journal, exec!, { child, park: a }); },
          questions: async entries => {
            await questions(t, entries);
            const digest = digestOf(t.callId, entries), q = digestOpenQuestion(entries, digest);
            const segment = digest.execAt.get(exec) ?? -1;
            if (!q || interrupted(a) || segment < 0 || !((digest.questionAt.get(q.qid) ?? -1) > segment) || entriesOf(journal, "answer-bound").some(e => e.call === t.callId && e.qid === q.qid && e.rev === q.rev)) return;
            await serial(async () => {
              const attention = entriesOf(journal, JT.attention).find(e => isEntry(e, JT.attention) && e.item.qid === q.qid && e.item.call === t.callId && e.item.rev === q.rev);
              const all = journal.entries();
              if (attention && Date.now() - attention.ts >= (config.k?.hibernateMs ?? 120000) && !interrupted(a) && current(journal, t.callId) === exec &&
                openAsked(all, t.callId, q.qid, q.rev) && !answerInFlight(all, t.callId) &&
                !all.some(e => e.type === "answer-bound" && e.call === t.callId && e.qid === q.qid && e.rev === q.rev) &&
                !has(journal, JT.fenced, exec!) && hibernation(journal, t.callId)?.exec !== exec) {
                await journal.append("hibernated", { call: t.callId, exec, qid: q.qid, rev: q.rev }); a.wake();
              }
            });
          }, recordUsage: values => recordUsage(t, values), usage: entries => digestOf(t.callId, entries).usage,
          wrote: path => wrote(t, exec!, cwd, path),
          modelControl: event => modelControl(journal, exec!, event),
          exactUsage: async event => {
            // EX6: the usage of every provider request of an exact call (and of a rebuilt one: it shows the cost).
            if (!t.exactMode) return;
            const usage = (event.message as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } } | undefined)?.usage;
            if (!usage) return;
            await serial(() => journal.append("exact-usage", { call: t.callId, exec, input: usage.input ?? 0, cacheRead: usage.cacheRead ?? 0,
              cacheWrite: usage.cacheWrite ?? 0, output: usage.output ?? 0, costUsd: usage.cost?.total ?? 0 }));
          },
          switched: event => switched(exec!, journal, event), answered: event => answered(t, exec!, event), pendingSwitch: () => pendingSwitch(exec!),
          limits: effectiveLimits,
        });
        if (scopeUnit && !has(journal, "resource-limit", exec) && await checkLinuxScopeOom(scopeUnit, fullChildEnv)) {
          const lim = effectiveLimits();
          const message = `Resource limit exceeded: killed by Linux cgroup OOM (memoryMb limit: ${lim?.memoryMb ?? "?"} MiB)`;
          await serial(async () => {
            if (!has(journal, "resource-limit", exec!)) {
              await journal.append("resource-limit", { exec, call: t.callId, kind: "memory", limit: lim?.memoryMb, message });
            }
          });
        }
      } finally { await fence(journal, exec, { child, park: a }); a.live = undefined; }
    }
  }
  /**
   * P28: reconcile an answer forwarded before an interrupted asker hibernated. A consumed answer continues the
   * session; an unconsumed one binds like an answer given during hibernation and retires its original forward.
   * The reply "apply" already given (and any retry with the same rid) stays true.
   */
  async function adoptAnswer(journal: JournalHandle, call: string, sleeping: Entry) {
    const entries = await readCall(journal, call);
    await serial(async () => { await repairConsumedAnswers(journal, call, entries); await adopt(journal, call, sleeping, entries); });
  }
  /** A fenced asker may have consumed its forwarded answer before the fence. Publish the binding first, then its
   *  derived resolution and delivery: every prefix is repaired on retry/recovery. Never resend the answer; the next
   *  execution uses a plain continue in the same session. Called serially, only after the current execution is fenced. */
  async function repairConsumedAnswers(journal: JournalHandle, call: string, entries: readonly SessionEntry[]) {
    const exec = current(journal, call);
    if (!exec || !has(journal, JT.fenced, exec) || sealed(journal, call) || journal.entries().some(e => e.type === "retired" && e.call === call)) return;
    const digest = digestOf(call, entries);
    for (const f of entriesOf(journal, "forward").filter(e => e.dest === call)) {
      const env = f.envelope as Envelope, qid = env.cond?.qid, rev = env.cond?.rev;
      if (env.kind !== "answer" || !digest.questions.some(q => q.qid === qid && q.rev === rev) ||
        journal.entries().some(e => e.type === "forward-retired" && e.rid2 === f.rid2)) continue;
      const receipt = digest.receipts.get(String(f.rid2)), details = receipt?.message?.details ?? receipt?.details;
      if (!receipt || details?.qid !== qid || details?.rev !== rev) continue;
      // The binding must not outlive the evidence it derives: fsync the native receipt before journal publication.
      await collectReceipts(call, [...entries]);
      const binding = journal.entries().find(e => e.type === "answer-bound" && e.call === call && e.qid === qid && e.rev === rev);
      // A normal settled turn needs no continuation, nor does an answer consumed in an earlier execution. A receipt
      // in this execution counts even if observation already resolved its attention before the fence.
      const sleeping = hibernation(journal, call), segment = digest.execAt.get(exec);
      const at = entries.indexOf(receipt), consumedHere = segment !== undefined && at > segment;
      // The execution stopped ON that ask: its result is the answer receipt and nothing ran after it (no report, no
      // question, no tool call, no finished assistant turn, no other unfinished tool). Otherwise the execution went on
      // working after the answer and its own evidence (report, once + dangling, loss) decides as usual.
      const after = entries.slice(at + 1);
      const stoppedOnAsk = consumedHere && receipt.message?.role === "toolResult" && receipt.message.toolName === "ask" &&
        !evidence([...entries], exec).dangling.length &&
        !after.some(e => e.type === "custom" && (e.customType === CT.report || e.customType === CT.question) ||
          e.message?.role === "assistant" && ((Array.isArray(e.message.content) && e.message.content.some(b => b.type === "toolCall")) ||
            (e.message.stopReason !== "aborted" && e.message.stopReason !== "error")));
      const superseded = supersededBy(details);
      const sleepingAnswered = sleeping?.exec === exec && (sleeping.qid === qid && sleeping.rev === rev ||
        superseded.some(q => q.qid === sleeping.qid && q.rev === sleeping.rev));
      if (!binding && (sleepingAnswered || stoppedOnAsk && !has(journal, "settled", exec)))
        await journal.append("answer-bound", { call, qid, rev, rid: f.rid, rid2: f.rid2, hash: f.hash, reason: "answered-in-session",
          ...(superseded.length ? { superseded } : {}) });
      await resolveBoundAnswer(journal, call, qid, rev);
      for (const q of superseded) await resolveQuestion(journal, call, q.qid, q.rev, "superseded");
    }
    await forwardsDelivered(journal, call, [...entries]);
  }
  /** The forward whose adoption was begun (its envelope withdrawn from the child's inbox) and not yet bound. */
  async function adoptionBegun(journal: JournalHandle, call: string): Promise<Entry | undefined> {
    const sender = await outbox, all = journal.entries();
    return all.find(e => e.type === "forward" && e.dest === call && (e.envelope as Envelope).kind === "answer" &&
      !all.some(r => r.rid2 === e.rid2 && r.type === "forward-retired") && !!sender.recorded(contentHash([String(e.rid2), "withdraw-adopted"])));
  }
  /** P28, D3: bind a pending answer forward to hibernation `sleeping` (see adoptAnswer). `onlyBegun`: only one whose
   *  adoption was begun before a crash (its envelope is withdrawn, so it can reach the child only through this binding).
   *  Called serially. */
  async function adopt(journal: JournalHandle, call: string, sleeping: Entry, entries: readonly SessionEntry[], onlyBegun = false) {
    const all = journal.entries(), bound = boundAnswer(all, sleeping);
    if (bound) {
      // Repair an adoption cut off after its binding but before resolution/retirement. The original forward and
      // derived bound identity prove adoption; a consumed answer instead keeps its original delivered identity.
      await resolveBoundAnswer(journal, call, bound.qid, bound.rev);
      await resolveSuperseded(journal, call);
      const f = all.find(e => e.type === "forward" && e.dest === call && e.rid === bound.rid &&
        contentHash([String(e.rid2), "hibernated"]) === bound.rid2);
      if (f && !all.some(e => e.type === "forward-retired" && e.rid2 === f.rid2))
        await journal.append("forward-retired", { rid: f.rid, rid2: f.rid2, reason: "bound-to-hibernation" });
      if (f) await (await outbox).markResolved(String(f.rid2));
      return;
    }
    const begun = await adoptionBegun(journal, call);
    const receipts = new Set(entries.map(receiptId).filter(rid => rid !== undefined));
    // The answer to the question it hibernated on, else to another of its questions still open (an earlier one).
    const pending = all.filter(e => {
      if (e.type !== "forward" || e.dest !== call) return false;
      const env = e.envelope as Envelope;
      return env.kind === "answer" && !receipts.has(String(e.rid2)) && !all.some(r => r.rid2 === e.rid2 && (r.type === "forward-retired" || r.type === "forward-delivered")) &&
        (env.cond?.qid === sleeping.qid && env.cond?.rev === sleeping.rev || openAsked(all, call, env.cond?.qid, env.cond?.rev));
    });
    // An adoption begun before a crash is completed first: its envelope is already withdrawn.
    const f = pending.find(e => e.rid2 === begun?.rid2) ?? (onlyBegun ? undefined : pending.find(e => (e.envelope as Envelope).cond?.qid === sleeping.qid) ?? pending[0]);
    if (!f) return;
    const { qid, rev } = (f.envelope as Envelope).cond!;
    const item = attentionEntries(all).find(e => e.item.call === call && e.item.qid === qid && e.item.rev === rev)?.item;
    const message = String(((f.envelope as Envelope).body as { message?: unknown } | undefined)?.message ?? "");
    // A new identity: the stale answer may still sit in the child's inbox under the forward's rid2. It is withdrawn
    // there (D3; before the bound continue is sent, so the resumed child drops it first): the continue carries the
    // answer and what it supersedes. Idempotent by rid, so a crash before the binding sends it once.
    await (await outbox).send(call, "withdraw", { rids: [String(f.rid2)] }, undefined, { rid: contentHash([String(f.rid2), "withdraw-adopted"]) });
    await journal.append("answer-bound", { event: true, call, qid, rev, rid: f.rid, rid2: contentHash([String(f.rid2), "hibernated"]), hash: f.hash,
      message: `${HIBERNATED_NOTE}${withdrawn(all, call, sleeping, qid, rev)}\n\nQuestion: ${item?.text ?? qid}\nAnswer: ${message}`, ...supersedes(sleeping, qid, rev) });
    await resolveBoundAnswer(journal, call, qid, rev);
    if (qid !== sleeping.qid || rev !== sleeping.rev) await resolveQuestion(journal, call, sleeping.qid, sleeping.rev, "superseded");
    await journal.append("forward-retired", { rid: f.rid, rid2: f.rid2, reason: "bound-to-hibernation" });
    await (await outbox).markResolved(String(f.rid2));
  }
  async function replayForward(e: Entry) {
    const envelope = e.envelope as Envelope;
    await (await outbox).send(envelope.to, envelope.kind, envelope.body, envelope.cond, { rid: String(e.rid2) });
  }
  return {
    async reconfigure(apply) {
      let routerChanged = false;
      await serial(async () => {
        const before = routerConfigKey(settings().router);
        await apply();
        routerChanged = routerConfigKey(settings().router) !== before;
      });
      if (routerChanged) for (const a of active.values()) a.abortRouter?.();
      wake();
    },
    run(ticket) {
      const existing = completed.get(ticket.callId); if (existing) return existing;
      if (closed || suspending) return Promise.reject(shutdownError());
      journals.set(ticket.wid, ticket.journal);
      const a: Active = { ticket, controller: new AbortController(), stopped: false, wake: () => {}, promise: undefined!, onPark: new Set() };
      active.set(ticket.callId, a);
      a.promise = serial(async () => {
        // Repair a crash between wrote and attention (or between the two origin journals).
        for (const root of indexed().contested()) await remind(root);
        await resolveWorktrees();
      }).then(() => execute(a)).catch(error => {
        completed.delete(ticket.callId);
        if (a.retired || ticket.journal.entries().some(e => e.type === "retired" && e.call === ticket.callId)) return buildCallResult({ key: ticket.key, gen: ticket.gen, status: "stopped", output: "", error: "retired" });
        throw error;
      }).finally(async () => {
        const exec = current(ticket.journal, ticket.callId);
        try {
          if (exec && await fence(ticket.journal, exec)) await release(exec);
          // The writer lock outlives executions and restarts; it ends with the call (or its retirement).
          // Not before every execution is fenced: a later sweep proves it, and the next writer's admission releases it.
          if ((sealed(ticket.journal, ticket.callId) || a.retired || ticket.journal.entries().some(e => e.type === "retired" && e.call === ticket.callId))
            && writerFenced(ticket.journal.entries(), ticket.callId)) await writerRelease(ticket.callId);
        }
        finally {
          writerWaits.delete(ticket.callId);
          active.delete(ticket.callId); collected.delete(ticket.callId); for (const e of inUse.keys()) if (callOf(e) === ticket.callId) inUse.delete(e);
          for (const e of refusals.keys()) if (callOf(e) === ticket.callId) refusals.delete(e);
          for (const e of execHoldsProviderSlot.keys()) if (callOf(e) === ticket.callId) execHoldsProviderSlot.delete(e);
          for (const k of routerExhaustedReported) if (callOf(k.slice(0, k.indexOf("\n"))) === ticket.callId) routerExhaustedReported.delete(k);
          forgetCall(ticket.callId); wake();
        }
      });
      // Shutdown rejection is still delivered to callers, without an unhandled rejection during teardown.
      void a.promise.catch(() => {});
      completed.set(ticket.callId, a.promise);
      return a.promise;
    },
    async forward(req, ctx) {
      return serial(async () => {
        const dest = `${ctx.widRev}/${ctx.key}@${ctx.gen}`, hash = contentHash(req);
        journals.set(address(dest).wid, ctx.journal);
        if (ctx.journal.entries().some(e => e.type === "retired" && e.call === dest)) return { action: "reject", reason: req.kind === "send" && (req.body as SendBody).kind === "answer" ? "retired" : "stale-revision" } as const;
        const opening = active.get(dest)?.ticket.opening;
        if (opening && !sealed(ctx.journal, dest)) await (await outbox).send(dest, "task", { message: opening.message }, undefined, { rid: contentHash([opening.rid, "dispatch"]) });
        const prior = ctx.journal.entries().find(e => e.type === "forward" && e.rid === req.rid && e.dest === dest);
        if (prior) {
          if (prior.hash !== hash) return { action: "reject", reason: "identity-conflict" } as const;
          if ((prior.envelope as Envelope).kind === "answer") {
            await repairConsumedAnswers(ctx.journal, dest, await readCall(ctx.journal, dest));
            const exec = current(ctx.journal, dest);
            if (exec && has(ctx.journal, JT.fenced, exec)) { active.get(dest)?.wake(); wake(); }
          }
          if (!ctx.journal.entries().some(e => e.type === "forward-retired" && e.rid2 === prior.rid2)) await replayForward(prior);
          return { action: "apply" } as const;
        }
        const boundRetry = ctx.journal.entries().find(e => e.type === "answer-bound" && e.call === dest && e.rid === req.rid);
        if (boundRetry) {
          if (boundRetry.hash !== hash) return { action: "reject", reason: "identity-conflict" } as const;
          await resolveBoundAnswer(ctx.journal, dest, boundRetry.qid, boundRetry.rev);
          return { action: "apply" } as const;
        }
        if (sealed(ctx.journal, dest)) return { action: "reject", reason: req.kind === "send" && (req.body as SendBody).kind === "answer" ? "retired" : "call-sealed" } as const;
        if (req.kind === "send" && (req.body as SendBody).kind === "answer") {
          const sleeping = hibernation(ctx.journal, dest);
          await repairConsumedAnswers(ctx.journal, dest, await readCall(ctx.journal, dest));
          const exec = current(ctx.journal, dest);
          if (exec && has(ctx.journal, JT.fenced, exec)) { active.get(dest)?.wake(); wake(); }
          // An adoption begun before a crash (the earlier answer withdrawn from the inbox, not yet bound) binds first.
          if (sleeping && current(ctx.journal, dest) === sleeping.exec && !boundAnswer(ctx.journal.entries(), sleeping) && await adoptionBegun(ctx.journal, dest))
            await adopt(ctx.journal, dest, sleeping, await readCall(ctx.journal, dest), true);
          const priorAnswer = ctx.journal.entries().find(e => e.type === "answer-bound" && e.call === dest && e.qid === req.cond?.qid && e.rev === req.cond?.rev);
          if (priorAnswer) return priorAnswer.rid === req.rid && priorAnswer.hash === hash ? { action: "apply" } as const : { action: "reject", reason: "already-answered" } as const;
          // D2, D4: a superseded or carried question takes no answer.
          if (supersededByBinding(ctx.journal.entries(), dest, req.cond?.qid, req.cond?.rev) ||
            ctx.journal.entries().some(e => e.type === JT.attentionResolved && e.id === `q:${dest}:${req.cond?.qid}` && e.rev === req.cond?.rev && (e.resolution === "superseded" || e.resolution === "carried")))
            return { action: "reject", reason: "stale-rev" } as const;
          // A hibernated call takes one answer: to the question it hibernated on, or to another of its open questions (an
          // earlier one, still open while the child asked a reminder). Once one is bound, a further answer to another
          // open question is forwarded like any other: the resumed child takes it at its next ask.
          if (sleeping && current(ctx.journal, dest) === sleeping.exec &&
            !(sleeping.qid === req.cond?.qid && sleeping.rev === req.cond?.rev) && !openAsked(ctx.journal.entries(), dest, req.cond?.qid, req.cond?.rev))
            return { action: "reject", reason: "stale-rev" } as const;
          if (sleeping && current(ctx.journal, dest) === sleeping.exec && !boundAnswer(ctx.journal.entries(), sleeping)) {
            const { qid, rev } = req.cond!;
            const rid2 = forwardRid(req.rid, ctx.widRev, ctx.key, hash);
            const item = attentionEntries(ctx.journal.entries()).find(e => e.item.call === dest && e.item.qid === qid && e.item.rev === rev)?.item;
            // `event`: the `answered` event derives from this entry (an unmarked older one: from its resolution).
            await ctx.journal.append("answer-bound", { event: true, call: dest, qid, rev, rid: req.rid, rid2, hash,
              message: `${HIBERNATED_NOTE}${withdrawn(ctx.journal.entries(), dest, sleeping, qid, rev)}\n\nQuestion: ${item?.text ?? qid}\nAnswer: ${(req.body as SendBody).message ?? ""}`, ...supersedes(sleeping, qid, rev) });
            await resolveBoundAnswer(ctx.journal, dest, qid, rev);
            if (qid !== sleeping.qid || rev !== sleeping.rev) await resolveQuestion(ctx.journal, dest, sleeping.qid, sleeping.rev, "superseded");
            active.get(dest)?.wake(); wake();
            return { action: "apply" } as const;
          }
        }
        /** P12: a model request to this call, recorded with the rid given; a reject has no effect. */
        const requestModel = async (rid: string, choice: string, hash: string, cond?: Envelope["cond"]) => {
          let model = choice;
          let body: ModelBody;
          const exec = current(ctx.journal, dest);
          // P28: with no live execution (not started yet, between executions, hibernated while asking) the model is
          // recorded and the next execution launches on it (`requestedModel`); its slot is acquired then, as for any launch.
          const idle = !exec || has(ctx.journal, JT.fenced, exec) || !has(ctx.journal, "selected", exec);
          // A pool's name asks for its first model that can take the call now: provider not used up, and (for a running
          // call) a free slot; an entry with afterMs is skipped (it is for calls that waited for a slot), as failover
          // skips it. The call's own pool stays, so a used-up window later moves it on as before.
          const activeTicket = active.get(dest)?.ticket;
          const exclude = activeTicket?.spec.excludeModels;
          const agentThinking = activeTicket ? agentThinkingOf(activeTicket) : undefined;
          const usesLocalSlots = !idle && execUsesProviderSlots(ctx.journal, exec!);
          const pools = settings().pools, pool = pools && Object.hasOwn(pools, model) ? model : undefined;
          if (pool) {
            let models: Model[]; try { models = resolveModel(pool, pools); } catch { return { action: "reject", reason: "unknown-model" } as const; }
            const free = (p: string, id: string) => !usesLocalSlots || (holdings().some(h => h.exec === exec && h.pool === p) ||
              capacity({ kind: "provider", holders: holdings().filter(h => h.pool === p).length, capacity: settings().providers?.[p]?.slots ?? Infinity })) &&
              (holdings().some(h => h.exec === exec && h.pool === modelPool(p, id)) || !slotsFull(settings().providers, holdings(), p, id).model);
            const m = models.find(m => m.provider && m.afterMs === undefined && !unavailable(m.provider) && !modelExcluded(withThinking(m, agentThinking), exclude) && free(m.provider, m.id));
            if (!m) return { action: "reject", reason: "pool-unavailable" } as const;
            model = `${m.provider}/${m.id}${m.thinking ? `:${m.thinking}` : ""}`;
          }
          try {
            const m = parseModel(model);
            if (!m.provider) throw new Error("Missing provider");
            if (modelExcluded(withThinking(m, agentThinking), exclude)) return { action: "reject", reason: "model-excluded" } as const;
            body = { provider: m.provider, model: m.id, ...(m.thinking ? { thinking: m.thinking } : {}) };
          }
          catch { return { action: "reject", reason: "unknown-model" } as const; }
          const envelope: Envelope = { to: dest, kind: "model", body, ...(cond && Object.keys(cond).length ? { cond } : {}) };
          const rid2 = forwardRid(rid, ctx.widRev, ctx.key, hash);
          // Launching (`selected`, not `tracked` yet): the child may start on the old model; ask again in a moment.
          if (!idle && !has(ctx.journal, "tracked", exec!)) return { action: "reject", reason: "call-starting" } as const;
          if (!idle && pendingSwitch(exec!)) return { action: "reject", reason: "switch-pending" } as const;
          const full = !usesLocalSlots ? undefined : await reserveSwitch(exec!, body.provider, body.model, rid);
          if (full) return { action: "reject", reason: full } as const;
          await note(req.rid, model, idle ? "next-execution" : "next-request", pool);
          const entry = await ctx.journal.append("forward", { rid, rid2, dest, hash, envelope, choice });
          await replayForward(entry);
          if (idle) { active.get(dest)?.abortRouter?.(); active.get(dest)?.wake(); wake(); }
          return undefined;
        };
        let kind: Request["kind"], body: unknown;
        if (req.kind === "send" && (req.body as SendBody).kind === "follow-up" && (req.body as SendBody).model !== undefined) {
          // A follow-up naming a model, queued on unfinished work: the model request and the message are recorded in one
          // section, so a seal cannot come between them (both or neither). A replay finds the model request recorded.
          const mrid = modelRid(req.rid);
          if (!ctx.journal.entries().some(e => e.type === "forward" && e.rid === mrid && e.dest === dest)) {
            const refused = await requestModel(mrid, (req.body as SendBody).model!, contentHash([hash, "model"]));
            if (refused) return { action: "reject", reason: `model: ${refused.reason}` } as const;
          }
        }
        if (req.kind === "withdraw") {
          kind = "withdraw";
          const targets = (req.body as WithdrawBody).rids.flatMap(rid => [rid, modelRid(rid)]);
          body = { rids: ctx.journal.entries().filter(e => e.type === "forward" && e.dest === dest && targets.includes(String(e.rid))).map(e => String(e.rid2)) };
        } else if (req.kind === "send") {
          const send = req.body as SendBody; kind = send.kind;
          body = kind === "model" ? undefined : { message: send.message ?? "" };
          // A notify is held by the child while its question is open (asking, or hibernated until the answer): the
          // reply says which (orchestrator ledger `send-note`, once per rid, before the forward is recorded).
          if (kind === "notify" && !orch.entries().some(e => e.type === "send-note" && e.rid === req.rid))
            await orch.append("send-note", { rid: req.rid, delivery: openQuestion(await readCall(ctx.journal, dest)) ? "held-until-answer" : "steered" });
        } else return { action: "reject", reason: "unsupported" } as const;
        const cond = { ...req.cond }; delete cond.epoch;
        if (cond.after) {
          const dependency = ctx.journal.entries().find(e => e.type === "forward" && e.dest === dest && e.rid === cond.after);
          if (dependency) cond.after = String(dependency.rid2); else delete cond.after;
        }
        if (kind === "model") return (await requestModel(req.rid, (req.body as SendBody).model ?? "", hash, cond)) ?? { action: "apply" } as const;
        const envelope: Envelope = { to: dest, kind, body, ...(Object.keys(cond).length ? { cond } : {}) };
        const rid2 = forwardRid(req.rid, ctx.widRev, ctx.key, hash);
        const entry = await ctx.journal.append("forward", { rid: req.rid, rid2, dest, hash, envelope });
        await replayForward(entry);
        if (kind === "withdraw") {
          const exec = current(ctx.journal, dest), reservation = exec && pendingSwitch(exec);
          if (reservation && (req.body as WithdrawBody).rids.some(rid => rid === reservation.rid || modelRid(rid) === reservation.rid)) active.get(dest)?.wake();
          const idle = !exec || has(ctx.journal, JT.fenced, exec) || !has(ctx.journal, "selected", exec);
          if (idle) { active.get(dest)?.abortRouter?.(); active.get(dest)?.wake(); wake(); }
        }
        return { action: "apply" } as const;
      });
    },
    async stop(target) {
      const journal = journals.get(target.wid); if (!journal) return;
      const calls = new Set(journal.entries().filter(e => (e.type === JT.exec || e.type === COMMAND_INTENT) && (!target.callId || e.call === target.callId)).map(e => String(e.call)));
      for (const a of active.values()) if (a.ticket.wid === target.wid && (!target.callId || a.ticket.callId === target.callId)) calls.add(a.ticket.callId);
      for (const call of calls) { const a = active.get(call); if (a) { a.stopped = true; a.controller.abort(); } }
      await serial(async () => {
        for (const call of calls) if (!sealed(journal, call) && !entriesFor(journal, call).some(e => e.type === "stop-intent")) await journal.append("stop-intent", { call });
      });
      for (const call of calls) active.get(call)?.wake();
      wake();
      for (const call of calls) {
        const a = active.get(call);
        if (a) await settledOrParked(a);
        else if (entriesFor(journal, call).some(e => e.type === COMMAND_INTENT)) {
          // A command call nobody watches here (not adopted yet): end its tree, then seal it stopped.
          if (sealed(journal, call) || retiredCall(journal, call)) continue;
          const intent = entriesFor(journal, call).findLast(e => e.type === COMMAND_INTENT)!, id = String(intent.id);
          await endCommand(id, commandKnown(entriesFor(journal, call).findLast(e => e.type === COMMAND_STARTED && e.id === id)));
          const { wid, key, gen } = address(call);
          await sealCommand(journal, { wid, key, gen, callId: call, spec: {} } as CallTicket, id, { status: "stopped" },
            join(callDir(home, wid, key, gen), commandDirName(Number(intent.n)))).catch(error => { if (error?.name !== "ExecutorShutdown") throw error; });
        } else {
          const exec = current(journal, call); if (!exec || sealed(journal, call)) continue;
          // F1: a stuck fence leaves the call unsealed; the sweep seals it stopped once the exec is retired.
          if (!await fence(journal, exec)) continue;
          const { key, gen } = address(call);
          await finish(journal, call, exec, buildCallResult({ key, gen, status: "stopped", output: "" }));
        }
      }
    },
    async recover(wid, journal, options = {}) {
      journals.set(wid, journal);
      // A settled workflow (orchestrator/settled.ts) not decoded: every call recovered; only the sweep needs its executions.
      if (journal.loaded === false && options.settled) {
        seeds.set(journal, seededSweep(options.settled.sweep));
        return { calls: 0, skipped: options.settled.calls };
      }
      indexSweep(journal);
      // Batched (the engine recovers every workflow, then calls finishRecovery): the steps that do not depend on the
      // workflow run once, in finishRecovery.
      if (!options.batch) await serial(() => resolveWorktrees());
      await effects.recover(journal);
      // A call whose recovery ran to its end before (and that nothing concerned since) is not read again: all its
      // executions were fenced and released, its session read, its forwards, attention and inbox settled.
      // A retired command call's processes, if any still run (an orchestrator ended during its retirement), end now.
      if (entriesOf(journal, COMMAND_INTENT).length)
        for (const r of retiredCommandAttempts(journal.entries())) {
          const known: ProcInfo[] = [];
          if (r.start) known.push({ pid: r.pid!, ppid: 0, start: r.start });
          if (r.group?.start) known.push({ pid: Number(r.group.pid), ppid: 0, start: r.group.start });
          await endCommand(r.id, known);
        }
      const complete = completeCalls(journal, wid), execs = entriesOf(journal, JT.exec).filter(e => !complete.has(String(e.call)));
      for (const e of execs) {
        // F1: an exec whose fence fails stays unfenced and holding; its call parks until a sweep retires it.
        const exec = String(e.exec); if (await fence(journal, exec)) await release(exec);
      }
      // Quarantined workflows record every orphaned execution and writer-holding call durably as `quarantine-exec`:
      // fence through the normal path so timeouts keep slots and writer locks held and let sweep/restart retry.
      const quarantinedExecs = entriesOf(journal, "quarantine-exec");
      for (const e of quarantinedExecs) {
        const exec = String(e.exec), call = String(e.call);
        if (!has(journal, JT.fenced, exec) && await fence(journal, exec, { call })) await release(exec);
      }
      for (const call of new Set(quarantinedExecs.map(e => String(e.call)))) {
        await releaseQuarantinedWriter(journal, call);
      }
      // Writers that waited before the restart keep their order while their calls come back.
      const waits = entriesOf(journal, "writer-wait");
      if (waits.length) for (const e of [...waits, ...entriesOf(journal, "writer-acquired"), ...entriesOf(journal, JT.sealed), ...entriesOf(journal, "retired")].sort((x, y) => x.seq - y.seq)) {
        const call = String(e.call);
        if (e.type === "writer-wait" && !writerWaits.has(call)) writerWaits.set(call, { root: String(e.root), since: e.ts, recovered: Date.now() });
        else if (e.type === "writer-acquired" || e.type === JT.sealed || e.type === "retired") { const w = writerWaits.get(call); if (w?.recovered !== undefined) writerWaits.delete(call); }
      }
      const calls = new Set(execs.map(e => String(e.call)));
      for (const call of calls) {
        const session = await readCall(journal, call), values = sessionUsage(session, call);
        await serial(async () => {
          await repairConsumedAnswers(journal, call, session);
          await forwardsDelivered(journal, call, session);
          const recorded = new Set(entriesFor(journal, call).filter(e => e.type === "usage").map(e => e.id));
          for (const u of values) if (!recorded.has(u.id)) await journal.append("usage", { call, ...u });
          if (sealed(journal, call) || retiredCall(journal, call)) {
            await retireForwards(journal, call); await retireAttention(journal, call); await unknownAttention(journal, call);
          } else {
            await resolveSuperseded(journal, call);
            if (session.length) await resolveCarried(journal, call, digestOf(call, session).questions);
          }
        });
        if (!active.has(call)) forgetCall(call);
      }
      const retiredForwards = new Set(entriesOf(journal, "forward-retired").map(r => r.rid2));
      for (const e of entriesOf(journal, "forward").filter(e => !retiredForwards.has(e.rid2))) await replayForward(e);
      const ended = [...calls].filter(call => sealed(journal, call) || retiredCall(journal, call));
      if (options.batch) unfinished.push({ journal, calls: ended });
      else {
        await (await outbox).republishPending();
        await finishCalls(journal, ended);
      }
      return { calls: calls.size, skipped: new Set(entriesOf(journal, JT.exec).map(e => String(e.call))).size - calls.size };
    },
    async finishRecovery() {
      const batch = unfinished.splice(0);
      await serial(() => resolveWorktrees());
      const sender = await outbox;
      await sender.republishPending();
      // E2: republication may restore envelopes of sealed calls, also of calls skipped as complete; the seal resolves them.
      const destinations = sender.pendingDestinations();
      for (const call of destinations) {
        const wid = callWid(call), journal = wid === undefined ? undefined : journals.get(wid);
        if (wid !== undefined && journal && completeCalls(journal, wid).has(call) && sealed(journal, call)) await collectSealed(call).catch(error => console.error(`durable-subagents: inbox cleanup of ${call} failed: ${String(error)}`));
      }
      for (const { journal, calls } of batch) await finishCalls(journal, calls);
    },
    recovered(journal, call) {
      const wid = address(call).wid;
      return completeCalls(journal, wid).has(call) && ![...folded().writers.values()].some(w => w.call === call);
    },
    async retire(widRev) {
      const journal = journals.get(widRev.slice(0, widRev.lastIndexOf("@"))); if (!journal) return;
      const calls = new Set(journal.entries().filter(e => (e.type === JT.exec || e.type === COMMAND_INTENT) && String(e.call).startsWith(`${widRev}/`)).map(e => String(e.call)));
      for (const a of active.values()) if (a.ticket.widRev === widRev) { a.retired = true; a.controller.abort(); calls.add(a.ticket.callId); }
      await serial(async () => { for (const call of calls) if (!journal.entries().some(e => e.type === "retired" && e.call === call)) await journal.append("retired", { call }); });
      for (const call of calls) active.get(call)?.wake();
      wake();
      for (const call of calls) {
        const a = active.get(call); if (a) await settledOrParked(a);
        for (const e of journal.entries().filter(e => e.type === JT.exec && e.call === call)) if (await fence(journal, String(e.exec))) await release(String(e.exec));
        // A command call's processes end with its retirement (one nobody watched here included).
        const intent = sealed(journal, call) ? undefined : entriesFor(journal, call).findLast(e => e.type === COMMAND_INTENT);
        if (intent) await endCommand(String(intent.id), commandKnown(entriesFor(journal, call).findLast(e => e.type === COMMAND_STARTED && e.id === intent.id)));
        await serial(async () => { await retireForwards(journal, call); await retireAttention(journal, call); });
      }
    },
    busy: () => active.size > 0,
    exclusive: fn => serial(fn),
    quiesce() {
      paused = true;
      const live = [...active.values()].filter(a => a.live).map(a => ({ wid: a.ticket.wid, key: a.ticket.key, gen: a.ticket.gen, callId: a.ticket.callId, ...a.live! }));
      // Command calls never count as live: they keep running across a restart and the successor adopts them.
      const commands = [...active.values()].filter(a => isCommandCall(a.ticket.spec)).length;
      return { live, commands, resume: () => { paused = false; for (const fn of [...unpaused]) fn(); } };
    },
    suspend(only?: (wid: string) => boolean) {
      // A drain with fence does not fence command calls: they keep running and seal (the held workflow starts nothing
      // after them). Only the orchestrator's exit (shutdown) ends their watchers, leaving the processes running.
      // One that has not started (no intent: waiting for the writer lock, say) is suspended like a call not launched.
      const suspendable = (a: Active) => closed || !isCommandCall(a.ticket.spec) || (!a.commandStarting && !entriesFor(a.ticket.journal, a.ticket.callId).some(e => e.type === COMMAND_INTENT));
      if (only) { // scoped (one session's quit, one workflow): other workflows keep running and dispatching
        const targets = [...active.values()].filter(a => only(a.ticket.wid) && suspendable(a));
        for (const a of targets) { a.suspended = true; a.controller.abort(); a.wake(); }
        wake();
        return (async () => {
          const results = await Promise.allSettled(targets.map(a => a.promise));
          await queue;
          const failed = results.find(r => r.status === "rejected" && r.reason?.name !== "ExecutorShutdown");
          if (failed?.status === "rejected") throw failed.reason;
        })();
      }
      if (suspending) return suspending;
      const targets = [...active.values()].filter(suspendable);
      for (const a of targets) { a.suspended = true; a.controller.abort(); a.wake(); }
      wake();
      suspending = (async () => {
        const results = await Promise.allSettled(targets.map(a => a.promise));
        await queue;
        const failed = results.find(r => r.status === "rejected" && r.reason?.name !== "ExecutorShutdown");
        if (failed?.status === "rejected") throw failed.reason;
      })().finally(() => { suspending = undefined; });
      return suspending;
    },
    async shutdown() {
      if (closed) return;
      closed = true; clearInterval(sweepTimer);
      if (sweepSoon) { clearTimeout(sweepSoon); sweepSoon = undefined; }
      try {
        await this.suspend();
        // Command watchers end at once (their processes keep running; the next start adopts them), also when an
        // earlier drain's suspension was still settling and did not include them.
        const commands = [...active.values()].filter(a => isCommandCall(a.ticket.spec));
        for (const a of commands) a.wake();
        await Promise.allSettled(commands.map(a => a.promise));
        await sweeping;
      }
      finally { await queue; await (await outbox).close(); }
    },
  };
}
