// Pi-side ledger state: only projections used by readers, never decoded ledger history or run bodies.
import { join } from "node:path";
import * as v8 from "node:v8";
import { readBinaryCache, writeBinaryCache } from "../kernel/cache.ts";
import { fileIdentityKey } from "../kernel/fsx.ts";
import { forgetJournalSnapshot, journalPrefixMark, matchesPrefixMark, readJournalFold, type JournalFold, type JournalPrefixMark } from "../kernel/journal.ts";
import { cacheDir, orchLedger, journalPath } from "../paths.ts";
import { JT, type Entry, type Request, type RunBody } from "../types.ts";
import { LEDGER_ENTRY_TYPES, applyLedger, emptyLedger, type LedgerState } from "./ledger.ts";
import { labelsOf } from "../events/derive.ts";

type Created = Pick<Entry, "seq" | "ts"> & { wid: unknown; rid: unknown; origin: unknown };
type Drain = Pick<Entry, "seq" | "ts" | "type">;
export interface ReaderLedger {
  created: Map<unknown, Created>;
  /** Last creation per wid for status fallback; the first creation is used for membership and hold semantics. */
  origins: Map<string, unknown>;
  intents: Map<string, unknown>;
  revisions: Map<string, number>;
  pruned: Set<string>;
  labels: Map<string, Record<string, string>>; runLabels: Map<string, Record<string, string>>;
  sessions: Map<string, string>; runSessions: Map<string, string>;
  global?: Drain; byWid: Map<unknown, Drain>; byOrigin: Map<unknown, Drain>; lastDrain?: Drain;
  state: LedgerState;
  createdRids: Map<unknown, { wid: unknown }>;
  decisions: Map<string, { type: "applied" | "rejected"; reason?: string }>;
  /** UI controls consume the first resolution, including an identity-conflict refusal. */
  resolutions: Map<string, { seq: number; type: "applied" | "rejected"; reason?: string }>;
  sendNotes: Map<unknown, Entry>;
  /** Admission-ordered wake runs, indexed by caller address; no unrelated workflow journal is read. */
  wakeRuns: Map<string, { rid: string; to: string; caller: string; admitted?: true }>;
  wakeByTo: Map<string, string[]>;
}
export function emptyReaderLedger(): ReaderLedger {
  return { created: new Map(), origins: new Map(), intents: new Map(), revisions: new Map(), pruned: new Set(), labels: new Map(), runLabels: new Map(), sessions: new Map(), runSessions: new Map(),
    byWid: new Map(), byOrigin: new Map(), state: emptyLedger(), createdRids: new Map(), decisions: new Map(), resolutions: new Map(), sendNotes: new Map(), wakeRuns: new Map(), wakeByTo: new Map() };
}
/** Reader-only projections, combined with applyLedger's type list by the byte filter. */
export const READER_ENTRY_TYPES = [JT.created, 'create-intent', 'revise-intent', 'request', 'pruned', 'drain', 'undrain',
  JT.admitted, JT.applied, JT.rejected, 'send-note'] as const;
const discardedLedgerTypes: readonly string[] = ['switch-observed', 'skip', 'writer-hold', 'writer-release'];
export function applyReaderLedger(ix: ReaderLedger, e: Entry): void {
  if (e.type === JT.created) {
    if (!ix.created.has(e.wid)) ix.created.set(e.wid, { seq: e.seq, ts: e.ts, wid: e.wid, rid: e.rid, origin: e.origin });
    ix.origins.set(String(e.wid), e.origin);
    if (!ix.createdRids.has(e.rid)) ix.createdRids.set(e.rid, { wid: e.wid });
    const labels = ix.runLabels.get(String(e.rid)), session = ix.runSessions.get(String(e.rid));
    if (labels) { if (!ix.labels.has(String(e.wid))) ix.labels.set(String(e.wid), labels); ix.runLabels.delete(String(e.rid)); }
    if (session) { if (!ix.sessions.has(String(e.wid))) ix.sessions.set(String(e.wid), session); ix.runSessions.delete(String(e.rid)); }
  } else if (e.type === "create-intent") {
    if (!ix.intents.has(String(e.wid))) ix.intents.set(String(e.wid), e.origin);
  } else if (e.type === "revise-intent") {
    const revision = Number(e.revision), wid = String(e.wid);
    if (Number.isFinite(revision)) ix.revisions.set(wid, Math.max(revision, ix.revisions.get(wid) ?? 0));
  } else if (e.type === "request") {
    const r = e.request as { rid?: unknown; kind?: unknown; body?: unknown } | undefined;
    const body = r?.kind === 'run' ? r.body as RunBody | undefined : undefined;
    if (body?.wake && typeof body.wake.to === 'string' && typeof body.caller === 'string' && typeof r?.rid === 'string' && !ix.wakeRuns.has(r.rid)) {
      ix.wakeRuns.set(r.rid, { rid: r.rid, to: body.wake.to, caller: body.caller });
    }
    const labels = r?.kind === "run" ? labelsOf(r.body) : undefined;
    if (labels && typeof r?.rid === "string") ix.runLabels.set(r.rid, labels);
    const session = r?.kind === "run" ? (r.body as { session?: unknown } | null)?.session : undefined;
    if (typeof session === "string" && session && typeof r?.rid === "string") ix.runSessions.set(r.rid, session);
  } else if (e.type === JT.admitted && e.kind === 'run') {
    const run = ix.wakeRuns.get(String(e.rid));
    if (run && !run.admitted) {
      run.admitted = true;
      const list = ix.wakeByTo.get(run.to) ?? []; list.push(run.rid); ix.wakeByTo.set(run.to, list);
    }
  } else if (e.type === "pruned") {
    ix.pruned.add(String(e.wid)); ix.labels.delete(String(e.wid)); ix.sessions.delete(String(e.wid));
  } else if (e.type === "drain" || e.type === "undrain") {
    const drain = { seq: e.seq, ts: e.ts, type: e.type };
    if (e.type === "drain") ix.lastDrain = drain;
    if (e.wid === undefined && e.origin === undefined) ix.global = drain;
    if (e.wid !== undefined) ix.byWid.set(e.wid, drain);
    if (e.origin !== undefined) ix.byOrigin.set(e.origin, drain);
  }
  if (e.type === JT.rejected) { ix.runLabels.delete(String(e.rid)); ix.runSessions.delete(String(e.rid)); }
  if (e.type === JT.applied || e.type === JT.rejected) {
    const resolution = { type: e.type, ...(e.type === JT.rejected ? { reason: String(e.reason) } : {}) };
    if (!ix.resolutions.has(e.rid as string)) ix.resolutions.set(e.rid as string, { seq: e.seq, ...resolution });
    if (!(e.type === JT.rejected && e.reason === "identity-conflict") && !ix.decisions.has(e.rid as string)) ix.decisions.set(e.rid as string, resolution);
  }
  if (e.type === "send-note") ix.sendNotes.set(e.rid, { seq: e.seq, ts: e.ts, type: e.type, rid: e.rid, model: e.model, effect: e.effect, pool: e.pool, delivery: e.delivery });
  // applyLedger is shared with the orchestrator; reader projections discard execution-only switch history/skips.
  // A holder needs only pool/slot/exec, not any extra payload the entry might carry.
  if (e.type === "hold") applyLedger(ix.state, { seq: e.seq, ts: e.ts, type: e.type, pool: e.pool, slot: e.slot, exec: e.exec });
  else if (!discardedLedgerTypes.includes(e.type)) applyLedger(ix.state, e);
  ix.state.seen++;
}
export function readerHold(ix: ReaderLedger, wid: string, origin?: string): Drain | undefined {
  const candidates = [ix.global, ix.byWid.get(wid), origin !== undefined ? ix.byOrigin.get(origin) : undefined];
  const last = candidates.reduce<Drain | undefined>((a, b) => b && (!a || b.seq > a.seq) ? b : a, undefined);
  const created = ix.created.get(wid);
  return last?.type === "drain" && (!created || created.seq < last.seq) ? last : undefined;
}
const readers = new Map<string, JournalFold<ReaderLedger>>();
const savedCheckpoints = new Map<string, { dev: string; ino: string; length: number }>();
const READER_LEDGER_CHECKPOINT_VERSION = 1;
const CHECKPOINT_MIN_BYTES = 64 * 1024;
const CHECKPOINT_STRIDE_BYTES = 256 * 1024;
interface ReaderLedgerCheckpoint { v: number; home: string; mark: JournalPrefixMark; state: ReaderLedger }
export const readerLedgerCheckpointPath = (home: string) => join(cacheDir(home), "reader-ledger.bin");
function isReaderLedger(value: unknown): value is ReaderLedger {
  const ix = value as Partial<ReaderLedger> | undefined;
  return !!ix && ix.created instanceof Map && ix.origins instanceof Map && ix.intents instanceof Map &&
    ix.revisions instanceof Map && ix.pruned instanceof Set && ix.labels instanceof Map && ix.runLabels instanceof Map &&
    ix.sessions instanceof Map && ix.runSessions instanceof Map && ix.byWid instanceof Map && ix.byOrigin instanceof Map &&
    ix.createdRids instanceof Map && ix.decisions instanceof Map && ix.resolutions instanceof Map &&
    ix.sendNotes instanceof Map && ix.wakeRuns instanceof Map && ix.wakeByTo instanceof Map &&
    !!ix.state && ix.state.held instanceof Map && ix.state.writers instanceof Map && ix.state.observed instanceof Set &&
    ix.state.skips instanceof Map && ix.state.exhausted instanceof Map;
}
function loadReaderLedgerCheckpoint(home: string, path: string): JournalFold<ReaderLedger> | undefined {
  const payload = readBinaryCache(readerLedgerCheckpointPath(home));
  if (!payload) return undefined;
  try {
    const cp = v8.deserialize(payload) as Partial<ReaderLedgerCheckpoint> | undefined;
    if (!cp || cp.v !== READER_LEDGER_CHECKPOINT_VERSION || cp.home !== home || !cp.mark || !isReaderLedger(cp.state)) return undefined;
    if (!matchesPrefixMark(path, cp.mark)) return undefined;
    savedCheckpoints.set(path, { dev: cp.mark.dev, ino: cp.mark.ino, length: cp.mark.length });
    return { dev: cp.mark.dev, ino: cp.mark.ino, size: cp.mark.length, length: cp.mark.length, seen: cp.mark.seen, state: cp.state };
  } catch { return undefined; }
}
function saveReaderLedgerCheckpoint(home: string, path: string, record: JournalFold<ReaderLedger>): void {
  if (record.length < CHECKPOINT_MIN_BYTES || record.seen < 1) return;
  const prev = savedCheckpoints.get(path);
  if (prev && prev.dev === record.dev && prev.ino === record.ino && record.length - prev.length < CHECKPOINT_STRIDE_BYTES) return;
  const mark = journalPrefixMark(path, record.length, record.seen);
  if (!mark || mark.dev !== record.dev || mark.ino !== record.ino) return;
  try {
    const payload = v8.serialize({ v: READER_LEDGER_CHECKPOINT_VERSION, home, mark, state: record.state } satisfies ReaderLedgerCheckpoint);
    writeBinaryCache(readerLedgerCheckpointPath(home), payload, path);
    savedCheckpoints.set(path, { dev: mark.dev, ino: mark.ino, length: mark.length });
  } catch { /* A cache failure only costs a full fold next start. */ }
}
// Canonical writer JSON: these are exactly the types that affect reader projections or applyLedger below.
const needles = [...new Set([...READER_ENTRY_TYPES.filter(type => type !== 'request' && type !== JT.admitted),
  ...LEDGER_ENTRY_TYPES.filter(type => !discardedLedgerTypes.includes(type))])].map(type => `"type":${JSON.stringify(type)}`);
// Run requests and run admissions affect labels/session and caller wake routing; other request kinds have no projection.
needles.push('"kind":"run"');
export function readerLedger(home: string): JournalFold<ReaderLedger> {
  const path = orchLedger(home);
  // Drop any raw snapshot loaded by another read path in this process. This reader never creates one itself.
  forgetJournalSnapshot(path);
  const prior = readers.get(path) ?? loadReaderLedgerCheckpoint(home, path);
  try {
    const record = readJournalFold(path, prior, emptyReaderLedger, applyReaderLedger, { needles });
    if (record) { record.state.state.seen = record.seen; readers.set(path, record); saveReaderLedgerCheckpoint(home, path, record); return record; }
    readers.delete(path);
    savedCheckpoints.delete(path);
    return { dev: "0", ino: "0", size: 0, length: 0, seen: 0, state: emptyReaderLedger() };
  } catch (error) { readers.delete(path); throw error; } // a partial fold is never retried as an accepted prefix
}
export interface WakeStatus { to: string; state: 'pending' | 'applied' | 'skipped' | 'rejected'; rev?: number; generation?: number; reason?: string }
export interface AwaitingRun { request: string; wid?: string; state: 'pending' | 'running' | 'finished' }
type WakeFold = { rev: number; outcome?: Omit<WakeStatus, 'to'> };
const wakeReaders = new Map<string, JournalFold<WakeFold>>();
/** Only matching wake runs are read, incrementally, with a byte filter for completion and wake receipts. */
function wakeFacts(home: string, wid: string): WakeFold {
  const path = journalPath(home, wid);
  try {
    const record = readJournalFold<WakeFold>(path, wakeReaders.get(path), () => ({ rev: 0 }), (state, e) => {
      if (e.type === JT.done) state.rev++;
      if (e.type === 'wake-outcome') state.outcome = { state: e.state as WakeStatus['state'], rev: Number(e.rev),
        ...(typeof e.generation === 'number' ? { generation: e.generation } : {}), ...(typeof e.reason === 'string' ? { reason: e.reason } : {}) };
    }, { needles: ['"type":"workflow-done"', '"type":"wake-outcome"'] });
    if (record) { wakeReaders.set(path, record); return record.state; }
    wakeReaders.delete(path); return { rev: 0 };
  } catch (error) { wakeReaders.delete(path); throw error; }
}
export function wakeStatus(home: string, request: Request | undefined, wid?: string): WakeStatus | undefined {
  const body = request?.kind === 'run' ? request.body as RunBody : undefined;
  if (!body?.wake) return undefined;
  const facts = wid ? wakeFacts(home, wid) : { rev: 0 } as WakeFold;
  return { to: body.wake.to, ...(facts.outcome && facts.outcome.rev === facts.rev ? facts.outcome : { state: 'pending' as const }) };
}
export function awaitingRuns(home: string, wid: string, key: string, revision: number): AwaitingRun[] | undefined {
  const ix = readerLedger(home).state, out: AwaitingRun[] = [];
  for (const rid of ix.wakeByTo.get(`${wid}/${key}`) ?? []) {
    const run = ix.wakeRuns.get(rid)!;
    if (run.caller.slice(0, run.caller.indexOf('/')) !== `${wid}@${revision}` || ix.decisions.get(rid)?.type === 'rejected') continue;
    const created = ix.createdRids.get(rid), child = created ? String(created.wid) : undefined;
    if (child && ix.pruned.has(child)) continue;
    const facts = child ? wakeFacts(home, child) : undefined;
    if (facts?.rev && facts.outcome?.rev === facts.rev) continue;
    out.push({ request: rid.startsWith('req:') ? rid.slice(4) : rid, ...(child ? { wid: child } : {}), state: !child ? 'pending' : facts?.rev ? 'finished' : 'running' });
  }
  return out.length ? out : undefined;
}
export const readerLedgerIdentity = (record: Pick<JournalFold<ReaderLedger>, "dev" | "ino" | "size">): string => fileIdentityKey(record);
