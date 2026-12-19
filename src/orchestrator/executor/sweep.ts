// Private entries: skip{pool,model,until} in orchestrator ledger (K7); retired{call} in workflow (P14);
// fence-failed{exec,error} in workflow: a fence timed out, the call is parked until a sweep proves retirement.
import type { Containment, Entry, JournalHandle, ProcInfo } from "../../types.ts";
import { JT, attentionEntries, isEntry } from "../../types.ts";
import { Containment as PlatformContainment } from "../../platform/containment.ts";
import { readBeginIdentitySync, readGroupRecordSync } from "../../platform/job.ts";
import { ProcessTable } from "../../platform/proctable.ts";
import { isWinStart, sameCreation } from "../../platform/windows.ts";
import type { Model } from "../../compat/model.ts";
import { fenceAgent } from "./ended.ts";

/** Read verified Windows Job Object owner and wrapper identities from a gate's durable `jobDir`. */
export function gateJobProcesses(jobDir: unknown, tag?: string): ProcInfo[] {
  if (typeof jobDir !== "string" || !jobDir) return [];
  const out: ProcInfo[] = [];
  const add = (pid: number | undefined, start: string | undefined, ppid = 0) => {
    if (!pid || !Number.isInteger(pid) || pid <= 0 || !isWinStart(start)) return;
    if (out.some(k => k.pid === pid && (k.start === start || sameCreation(k.start, start)))) return;
    out.push({ pid, ppid, start, ...(tag ? { tag } : {}) });
  };
  const group = readGroupRecordSync(jobDir), began = readBeginIdentitySync(jobDir);
  add(group?.group?.pid, group?.group?.start);
  add(began?.pid, began?.start);
  add(group?.pid, group?.start, group?.group?.pid ?? began?.pid ?? 0);
  return out;
}

/** Merge durable Windows gate job identities with journaled `gate-tracked` entries, deduplicated by `(pid, start)`. */
export function gateJobTracked(jobDir: unknown, id: string, recorded: readonly ProcInfo[]): ProcInfo[] {
  const fromJob = gateJobProcesses(jobDir, id);
  if (!fromJob.length) return [...recorded];
  const out: ProcInfo[] = [...fromJob];
  for (const p of recorded) {
    if (out.some(k => k.pid === p.pid && (k.start === p.start || sameCreation(k.start, p.start)))) continue;
    out.push(p);
  }
  return out;
}

/** C2, F4: Real observers share snapshots; injected tables retain serialized access. */
export function serialContainment(table?: Pick<ProcessTable, "list">): PlatformContainment {
  if (!table || table instanceof ProcessTable) return new PlatformContainment(table);
  let queue: Promise<unknown> = Promise.resolve();
  return new PlatformContainment({ list(known, options) { const next = queue.then(() => table.list(known, options)); queue = next.catch(() => {}); return next; } });
}

/** K7: Three consecutive losses for a candidate within its pool suspend it for ten minutes. */
export async function skipLostCandidate(journal: JournalHandle, orch: JournalHandle, exec: string) {
  const selected = journal.entries().find(e => e.type === "selected" && e.exec === exec);
  if (!selected?.pool) return;
  const model = selected.model as Model, name = `${model.provider}/${model.id}`;
  if (orch.entries().some(e => e.type === "candidate-loss" && e.exec === exec)) return;
  // candidate-loss{pool,model,exec} is the durable cross-workflow K7 loss sequence.
  await orch.append("candidate-loss", { pool: selected.pool, model: name, exec });
  const history = orch.entries().filter(e => e.pool === selected.pool && ["candidate-loss", "candidate-success", "skip"].includes(e.type));
  const tail = history.slice(-3);
  if (tail.length === 3 && tail.every(e => e.type === "candidate-loss" && e.model === name))
    await orch.append("skip", { pool: selected.pool, model: name, until: Date.now() + 600000 });
}
// The gate path records outside the executor's serial section and the sweep inside it: each check-then-append of a
// fence record runs in this per-journal section, so two recorders that both find no record still write it once (A5).
const sections = new WeakMap<JournalHandle, Promise<unknown>>();
/** A5: Run a check-then-append of fence records alone on its journal. Not reentrant: never nest two. */
export function recordOnce<T>(journal: JournalHandle, operation: () => Promise<T>): Promise<T> {
  const result = (sections.get(journal) ?? Promise.resolve()).then(operation);
  const tail = result.catch(() => {}); sections.set(journal, tail);
  void tail.then(() => { if (sections.get(journal) === tail) sections.delete(journal); });
  return result;
}
/** F1: Record a fence timeout of an execution or gate identity once, with one unknown attention item for the origin. */
export function recordFenceFailure(journal: JournalHandle, id: string, call: string, error: unknown) {
  return recordOnce(journal, () => fenceFailure(journal, id, call, error));
}
async function fenceFailure(journal: JournalHandle, id: string, call: string, error: unknown) {
  if (!journal.entries().some(e => e.type === "fence-failed" && e.exec === id)) await journal.append("fence-failed", { exec: id, error: String(error) });
  const item = `fence:${id}`;
  if (journal.entries().some(e => isEntry(e, JT.attention) && e.item.id === item)) return;
  const text = id.startsWith("gate:")
    ? `Processes of gate ${id} did not exit after SIGKILL (${String(error)}). Its outcome stays unknown and is recorded once they are gone; check for stuck processes (e.g. blocked I/O).`
    : `Processes of execution ${id} did not exit after SIGKILL (${String(error)}). Call ${call} is paused and starts no new execution until they are gone; check for stuck processes (e.g. blocked I/O).`;
  await journal.append(JT.attention, { item: { id: item, rev: 1, kind: "unknown", text, wid: call.slice(0, call.lastIndexOf("@", call.indexOf("/"))), call } });
}
/** F1: Resolve the fence attention item of an identity that a later fence proved retired. */
export function resolveFenceAttention(journal: JournalHandle, id: string) {
  return recordOnce(journal, () => fenceAttentionResolved(journal, id));
}
/** The same, inside a `recordOnce` section. */
export async function fenceAttentionResolved(journal: JournalHandle, id: string) {
  const item = attentionEntries(journal.entries(), `fence:${id}`)[0]?.item;
  if (item && !journal.entries().some(e => e.type === JT.attentionResolved && e.id === `fence:${id}` && e.rev === item.rev))
    await journal.append(JT.attentionResolved, { id: `fence:${id}`, rev: item.rev, resolution: "fenced" });
}
type SweepHooks = {
  /** Execs whose last fence failed in this process (not yet recorded durably). */
  failing?: (exec: string) => boolean;
  /** A fence proved the exec retired; `wasFenced` tells whether `fenced` was already committed. */
  fenced?: (journal: JournalHandle, exec: string, call: string, wasFenced: boolean) => Promise<void>;
  failed?: (journal: JournalHandle, exec: string, call: string, error: unknown) => Promise<void>;
  /** The sweep state of a journal not decoded yet (seededSweep), so the sweep does not decode it. */
  seeded?: (journal: JournalHandle) => readonly string[] | undefined;
};
type SweepState = { count: number; fenced: Map<unknown, number>; retired: Set<unknown>; failed: Set<unknown>; gated: Set<unknown>; tracked: Map<string, ProcInfo[]>; execs: Entry[]; gates: Entry[] };
const sweeps = new WeakMap<JournalHandle, SweepState>();
export type SweepSeed = string;
export function sweepSeed(journal: JournalHandle): SweepSeed[] {
  return [...indexSweep(journal).fenced].sort((a, b) => a[1] - b[1]).map(([exec]) => String(exec));
}
/** Settled executions need only tags, in exec-entry order. Share the store's list; older test seeds keep their stored
 *  order until the journal is naturally decoded. Released object seeds already have exec-entry order. */
export function seededSweep(seed: readonly SweepSeed[]): readonly string[] { return seed; }

/** A1: Fold old history during recovery, so the first sweep does not allocate it on the timer path. */
export function indexSweep(journal: JournalHandle) {
  let state = sweeps.get(journal);
  if (!state) { state = { count: 0, fenced: new Map(), retired: new Set(), failed: new Set(), gated: new Set(), tracked: new Map(), execs: [], gates: [] }; sweeps.set(journal, state); }
  const { fenced, retired, failed, gated, tracked, execs, gates } = state, entries = journal.entries();
  while (state.count < entries.length) {
    const e = entries[state.count++]!;
    if (e.type === JT.exec || e.type === "quarantine-exec") execs.push(e);
    else if (e.type === "gate-intent") gates.push(e);
    else if (e.type === JT.fenced) {
      // One sequence number per retained tag preserves exec order without retaining the exec or its processes.
      if (!fenced.has(e.exec)) fenced.set(e.exec, execs.find(exec => exec.exec === e.exec)?.seq ?? e.seq);
      tracked.delete(String(e.exec));
    }
    else if (e.type === JT.attentionResolved && typeof e.id === "string" && e.id.startsWith("fence:")) failed.delete(e.id.slice(6));
    else if (e.type === "retired") retired.add(e.call);
    else if (e.type === "fence-failed") failed.add(e.exec);
    else if (e.type === "gate") { gated.add(e.id); tracked.delete(String(e.id)); failed.delete(e.id); }
    else if (e.type === "tracked" || e.type === "gate-tracked") {
      const id = String(e.type === "tracked" ? e.exec : e.id);
      if (fenced.has(id) || gated.has(id)) continue;
      const list = tracked.get(id) ?? [];
      if (!tracked.has(id)) tracked.set(id, list);
      list.push(e.type === "tracked" ? { pid: Number(e.pid), ppid: 0, start: String(e.start) } : e.process as ProcInfo);
    }
  }
  state.execs = execs.filter(e => !fenced.has(e.exec));
  state.gates = gates.filter(e => !gated.has(e.id));
  if (!state.execs.length) retired.clear();
  return state;
}

/** P23, F1, F2: Every K1 re-fence retired identities and retry failed fences (executions and gates without an outcome)
 *  with one shared scan; a failing identity is reported through `failed` and never stops the sweep of the others. */
export async function sweepExecutions(journals: Iterable<JournalHandle>, containment: Pick<Containment, "scan" | "fence">, hooks: SweepHooks = {}) {
  const targets: { journal: JournalHandle; exec: string; call: string; fenced: boolean; failed: boolean; tracked: ProcInfo[] }[] = [];
  for (const journal of journals) {
    const seed = journal.loaded === false ? hooks.seeded?.(journal) : undefined;
    const callOfExec = (exec: string) => { const s = exec.startsWith("command:") ? exec.slice(8) : exec; const cut = s.lastIndexOf("#"); return cut > 0 ? s.slice(0, cut) : s; };
    if (seed) {
      for (const exec of seed) targets.push({ journal, exec, call: callOfExec(exec), fenced: true, failed: !!hooks.failing?.(exec), tracked: [] });
      continue;
    }
    const { fenced, retired, failed, gated, tracked, execs, gates } = indexSweep(journal);
    // A gate whose recovery fence failed has no outcome yet; it is retried here until its processes are gone.
    for (const e of gates) {
      const id = String(e.id);
      if (e.type === "gate-intent" && !gated.has(id) && (failed.has(id) || hooks.failing?.(id)))
        targets.push({ journal, exec: id, call: String(e.call), fenced: false, failed: true, tracked: gateJobTracked(e.jobDir, id, tracked.get(id) ?? []) });
    }
    const ordered = [
      ...execs.map(e => ({ exec: String(e.exec), call: String(e.call), order: e.seq, fenced: false, quarantined: e.type === "quarantine-exec" })),
      ...[...fenced].map(([id, order]) => { const exec = String(id); return { exec, call: callOfExec(exec), order, fenced: true, quarantined: false }; }),
    ].sort((a, b) => a.order - b.order);
    for (const e of ordered) {
      const isFailed = failed.has(e.exec) || !!hooks.failing?.(e.exec);
      if (e.fenced || retired.has(e.call) || isFailed || e.quarantined)
        targets.push({ journal, exec: e.exec, call: e.call, fenced: e.fenced, failed: isFailed, tracked: e.fenced ? [] : tracked.get(e.exec) ?? [] });
    }
  }
  if (!targets.length) return;
  const live = await containment.scan(new Map(targets.map(t => [t.exec, t.tracked])));
  for (const t of targets) {
    if (t.fenced && !live.get(t.exec)?.length) { if (t.failed) await hooks.fenced?.(t.journal, t.exec, t.call, true); continue; }
    try {
      if (t.exec.startsWith("gate:") || t.exec.startsWith("command:")) await containment.fence(t.exec, t.tracked);
      else await fenceAgent(containment, t.journal, t.exec, t.tracked);
    }
    catch (error) { await hooks.failed?.(t.journal, t.exec, t.call, error); continue; }
    await hooks.fenced?.(t.journal, t.exec, t.call, t.fenced);
  }
}
