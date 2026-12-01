// Pinned internal contract between the orchestrator's workflow engine (O1a) and executor (O1b).
// Parent-owned. Both run inside the single orchestrator process (P2), which holds the OS lock and is the
// only writer of orchestrator.jsonl and every w/<wid>/journal.jsonl (A2). They share JournalHandles.
import type { AgentDefinition } from "../compat/agents.ts";
import type { PoolEntry } from "../compat/model.ts";
import type { ExactReason } from "./exact.ts";
import type { CallId, CallResult, CallSpec, JournalHandle, Request, ResourceLimits, Wid, WidRev } from "../types.ts";
import type { SweepSeed } from "./executor/sweep.ts";

/** Optional external stateless router & backpressure adapter in config.json. */
export interface RouterConfig {
  /** HTTP endpoint for POST route decisions, e.g. "http://127.0.0.1:7890/v1/route". */
  url?: string;
  /** Optional local executable adapter [cmd, ...args]: receives JSON on stdin, outputs JSON on stdout. */
  command?: string[];
  /** Optional fire-and-forget HTTP endpoint for outcome feedback (exhausted/rate_limited/ok). */
  outcomeUrl?: string;
  /** Optional static HTTP headers sent to url/outcomeUrl. */
  headers?: Record<string, string>;
  /** Optional extra environment variable names or `<PREFIX>_*` patterns that the router may pass through to child processes (in addition to `PI_ROUTER_*`, `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`). `DSA_*` and critical runtime/loader vars are always rejected. */
  allowEnv?: string[];
  /** Optional env var name holding Bearer token sent as Authorization header. */
  tokenEnv?: string;
  /** Optional env var name holding Bearer token for outcomeUrl (falls back to tokenEnv when omitted). */
  outcomeTokenEnv?: string;
  /** Per-request timeout in ms (integer 1..2147483647, default 2000). */
  timeoutMs?: number;
  /** Behavior when router is unreachable or errors: "wait" (default, fail-closed backpressure), "local" (fall back to local pools), or "fail" (seal call failed). */
  onError?: "wait" | "local" | "fail";
  /** Whether dsa still holds provider/model slots in orchestrator.jsonl when router is active. Default: false (router/proxy owns HTTP concurrency; dsa enforces maxRunning + memory + writerLock). */
  holdProviderSlots?: boolean;
}

/** User configuration: $DSA_HOME/config.json (all optional). */
export interface OrchestratorConfig {
  /** Default model when neither the call nor the agent names one (before pi's own settings default). */
  /** Require a decision_needed on every ask; snapshotted when each execution starts. Default false. */
  askRequireDecision?: boolean;
  /** EX1: keep the capture of every top-level pi session (default true). While it is off, no capture file is written
   *  and an exact run falls back (reason `no-capture`). */
  exactCapture?: boolean;
  defaultModel?: string;
  /** Optional host-wide cap on concurrently running agent executions (decoupled from provider HTTP slots). */
  maxRunning?: number;
  /** Optional per-origin cap on concurrently running non-command agent executions (queues politely when reached). */
  maxWipPerOrigin?: number;
  /** Optional default workflow usage budget (P31) applied when a workflow does not specify its own usageBudget. */
  defaultUsageBudget?: { costUsd?: number; tokens?: number };
  /** Optional list of directory path prefixes where writer calls are refused cleanly with "frozen-path:<prefix>". */
  freezePaths?: string[];
  /** Optional external stateless router & backpressure adapter. */
  router?: RouterConfig;
  /** Model pools: name -> ordered "provider/id[:thinking]" candidates (P12, D10); an entry `{ model, afterMs }` is
   *  taken only by a call that has waited `afterMs` for a slot. */
  pools?: Record<string, PoolEntry[]>;
  /** Provider slot capacities (V1). Missing provider = unlimited; optional case-insensitive quota-text patterns (XP1).
   *  `models`: per-model slot limits inside the provider (orchestrator/slots.ts); `slots` may be omitted only with it. */
  providers?: Record<string, { slots?: number; models?: Record<string, { slots: number }>; exhaustedPatterns?: string[] }>;
  memory?: { reserveMb?: number; perChildMb?: number };
  /** Default per-subagent process-tree resource limits (overridden field-by-field by CallSpec.limits). */
  limits?: ResourceLimits;
  /** K-parameters overrides (ms / counts). waitCheckMs: period of the waiting/moving check (events/waiting.ts, default 5000; read at orchestrator start). */
  /** Writer lock: "queue" (default) runs one writer call per git worktree at a time; "off" only reminds of observed
   *  shared writes. */
  writerLock?: "queue" | "off";
  /** resumeSpillMs: wait on a resumed pool call's full provider (default 120000; 0 immediate; null/negative disabled). */
  k?: Partial<Record<"lossBound" | "checkpointMs" | "stallMs" | "progressMs" | "switchTimeoutMs" | "idleExitMs" | "trackerMs" | "hibernateMs" | "spawnBudget" | "probeMs" | "eventRetentionMs" | "waitCheckMs", number>> & { resumeSpillMs?: number | null };
}

/** Everything the executor needs to run one call generation. */
export interface CallTicket {
  wid: Wid;
  widRev: WidRev;
  key: string;
  gen: number;
  callId: CallId;
  spec: CallSpec;
  agent: AgentDefinition;
  /** Absolute working directory of the call (spec.cwd resolved against the workflow cwd). */
  cwd: string;
  /** The workflow journal (shared handle; append-only; engine and executor both write). */
  journal: JournalHandle;
  /** Pinned workflow usage budget (P31a); the executor refuses dispatches and continuations once reached. */
  workflowBudget?: { tokens?: number; costUsd?: number };
  /** P33: pinned origin branch (JSONL of pi session entries, message/model entries only), when the run had one. */
  originSession?: string;
  /** EX2: the pinned capture of the origin session (the published copy the exact child splices) and its facts. */
  exactCapture?: { path: string; facts: { sha256: string; bytes: number; at: number; provider: string; model: string; api: string; thinking?: string } };
  /** EX5: the exactness of this call: "exact" (it splices the pinned capture) or "rebuilt" (it runs as a fork, with a reason). */
  exactMode?: { mode: "exact" | "rebuilt"; reason?: ExactReason };
  /** P37: this generation continues the session of an earlier, sealed generation of the same key. */
  continueFrom?: CallId;
  /** P37: the send that opened this generation; its message is the first thing the generation receives. */
  opening?: { rid: string; kind: "steer" | "follow-up"; message: string };
  /** "provider/id[:thinking]" a follow-up asked this generation to run on (replaces the continued session's model). */
  model?: string;
  /** Seal the call `failed` with this error without launching a child or preparing anything (the engine found the
   *  call cannot run, e.g. `pin-failed: …` when the workflow's pinned files no longer verify). Same seal path as a call
   *  whose preparation failed: forwards, attention, inbox, release and afterSeal as for any seal. */
  refusal?: string;
}

/** P19, P30, P32, P33: Call-scoped effects around executions, implemented in src/orchestrator/executor/effects/
 *  (default export `createEffects(ledgers): CallEffects`) and called by the executor run loop. Every method is
 *  idempotent from the workflow journal (intent entries are committed before effects) and safe to repeat after a crash. */
export interface CallEffects {
  /** Before the first execution of a call generation: create the worktree (P32) and/or the forked session (P33,
   *  published no-replace at `sessionPath`). Returns the working directory for every execution of the call. */
  prepare(t: CallTicket, ctx: { sessionPath: string }): Promise<{ cwd: string }>;
  /** After the fence and before the seal of an outcome that is not stopped/timeout/budget: run the gate (P30,
   *  contained as `gate:<call>#<attempt>`) and publish outputs (P19). May turn the result into gate-failed/unknown and
   *  add artifacts. `ctl.signal` aborts when stop/timeout/budget is decided during the gate: fence it and return. */
  beforeSeal(t: CallTicket, exec: string, result: CallResult, ctl: { signal: AbortSignal }): Promise<CallResult>;
  /** After the seal: remove a clean worktree after success; keep it otherwise (P32). */
  afterSeal(t: CallTicket, result: CallResult): Promise<void>;
  /** Recovery for one workflow: fence gate identities with an intent but no outcome (they then seal unknown). */
  recover(journal: JournalHandle): Promise<void>;
}

/** What one workflow's recovery did: calls recovered (read and repaired) and calls skipped as already recovered. */
export interface RecoveryCounts { calls: number; skipped: number }

/** An execution whose child (or gate before its seal) runs now. */
export interface LiveExecution { wid: Wid; key: string; gen: number; callId: CallId; exec: string; since: number; phase: "child" | "gate" }

export interface Executor {
  /** Start, or resume after recovery, one call. Idempotent per callId: a second call returns the same promise.
   *  Resolves only after JT.sealed is committed (V2); never rejects for model/tool failures (those seal). */
  run(ticket: CallTicket): Promise<CallResult>;
  /** P7: handle a child-addressed request admitted at "orch" (send / withdraw of a forwarded rid).
   *  Returns the orch-level decision; on apply the forward record is committed and rid' published. */
  forward(req: Request, ctx: { journal: JournalHandle; widRev: WidRev; key: string; gen: number }): Promise<{ action: "apply" } | { action: "reject"; reason: string }>;
  /** Stop a call or a whole workflow (fence, then seal "stopped"). */
  stop(target: { wid: Wid; callId?: CallId }): Promise<void>;
  /** P14: retire every call of one workflow revision: fence its executions and commit `retired{call}` (no seal);
   *  pending run() promises for those calls resolve with status "stopped" error "retired". Idempotent. */
  retire(widRev: WidRev): Promise<void>;
  /** Startup recovery for one workflow, BEFORE the engine replays it: fence every exec without JT.fenced
   *  (using persisted tracked identities), and re-derive pool holdings. Unsealed calls are settled later via run(). */
  /** With `settled` (the journal is a lazy handle of a settled workflow, see settled.ts): nothing is read or repaired;
   *  the executor keeps the journal and what its sweep needs of its executions. */
  recover(wid: Wid, journal: JournalHandle, options?: { batch?: boolean; settled?: { calls: number; sweep: SweepSeed[] } }): Promise<RecoveryCounts | void>;
  /** After batched recover() calls (`batch: true`) of every workflow: the steps that do not depend on one workflow
   *  (worktree reminders, outbox republication) and the end of each sealed call's recovery (inbox cleanup, receipt). */
  finishRecovery?(): Promise<void>;
  /** Whether the recovery of sealed or retired `call` is complete (recorded, nothing concerned it since) and it holds
   *  no writer lock: an orchestrator start has nothing to repair for it. */
  recovered?(journal: JournalHandle, call: CallId): boolean;
  /** True while any call is running or pending (used for idle exit, K6); a command call watched here counts until it
   *  seals, also in a held workflow. */
  busy(): boolean;
  /** Drain with fence (stop-all, quit): fence every running execution (or only those of workflows `only` selects)
   *  WITHOUT sealing (command calls are not fenced: they keep running and seal); their run() promises reject with an Error named "ExecutorShutdown"; the executor stays open and a
   *  later run() continues the call. */
  suspend(only?: (wid: string) => boolean): Promise<void>;
  /** Run `fn` as one step of the executor's serial queue: every command call's start decision (its intent append) is
   *  ordered against it. The engine records a drain this way. `fn` must not wait for the engine's request queue. */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>;
  /** Restart: stop launching executions (children and gates before a seal) and report those running now; `resume()`
   *  lets launches continue when the restart is refused. `commands`: command calls running now (never in `live`: they
   *  keep running across a restart and the successor adopts them). */
  quiesce?(): { live: LiveExecution[]; commands?: number; resume(): void };
  /** Orchestrator exit: suspend(), then close the outbox. */
  shutdown(): Promise<void>;
  /** Apply a config.json change between slot admissions (never inside one), then let waiting calls retry. */
  reconfigure?(apply: () => Promise<void>): Promise<void>;
}

export interface Ledgers {
  /** orchestrator.jsonl: request lifecycle records for "orch", JT.created, pool hold/release, epochs. */
  orch: JournalHandle;
  config: OrchestratorConfig;
  home: string;
}
