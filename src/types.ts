// Pinned shared contracts for pi-durable-subagents.
// Changing anything here needs parent approval: every module and test depends on it.
// Design references (repo-local, not published): design/principles.md (A1-A5, V1-V8), design/spec.md (P1-P38, K1-K11).

// ---------------------------------------------------------------------------
// Identities (spec §1)
// ---------------------------------------------------------------------------

/** Workflow id: ULID. */
export type Wid = string;
/** Workflow revision, e.g. "01J...@1". */
export type WidRev = `${string}@${number}`;
/** Call (generation) id, e.g. "01J...@1/E02@1". */
export type CallId = string;
/** Execution id, e.g. "01J...@1/E02@1#1.2" (attempt.epoch). Also the containment tag value. */
export type ExecId = string;
/** Request id: ULID, or a deterministic hash for derived requests (forwards). */
export type Rid = string;
/** Sender id: "main:<piSessionId>" | "cli:<uuid>" | "orch" | "eval:<wid>". */
export type SenderId = string;
/** Question id with revision handled separately. */
export type Qid = string;

// ---------------------------------------------------------------------------
// Durable logs (A1; spec §1; contract C11)
// ---------------------------------------------------------------------------

/** One committed journal entry. On disk: `<crc32 hex 8> <json>\n`. `seq` starts at 1 and is dense. */
export interface Entry<T extends string = string> {
  seq: number;
  /** Wall clock ms (display only; never used for ordering or budgets). */
  ts: number;
  type: T;
  [field: string]: unknown;
}

/** The fields of the entry types that more than one reader folds (executor admission, `status`, the UI, doctor).
 *  Readers narrow with `isEntry` instead of casting; an entry of another type keeps the loose `Entry` shape. */
export interface EntryFields {
  // journal
  attention: { item: AttentionItem };
  "attention-resolved": { id: string; rev: number; resolution?: string };
  exec: { exec: string; call: string };
  fenced: { exec: string };
  "fence-failed": { exec: string; error: string };
  sealed: { call: string; exec?: string; result: CallResult };
  ended: { exec: string; call: string; procs: { pid: number; command: string }[]; more?: number };
  // orchestrator.jsonl
  /** A slot of a provider (pool = provider name) or of memory; `reserved` holds the target of a pending model switch. */
  hold: { pool: string; slot: number; exec: string; reserved?: true; rid?: string };
  release: { pool: string; slot: number; exec: string };
  "switch-observed": { exec: string; rid: string; pool?: string };
  skip: { pool: string; model: string; until: number };
  "provider-exhausted": { provider: string; exec: string; since: number; nextTry: number; error: string };
  "provider-probe": { provider: string; exec: string };
  "provider-available": { provider: string; exec: string };
  /** The orchestrator settings in effect from here (config.json's orchestrator keys) and their hash. */
  config: { hash: string; config: Record<string, unknown> };
  "config-rejected": { error: string; hash?: string };
  /** The orchestrator that holds the lock from here: its package version and process. */
  /** `recovery`: it recovers the workflows of the home before it dispatches anything, until its `recovered`. */
  orchestrator: { version: string; pid: number; start?: string; pi?: string | null; recovery?: true };
  /** That orchestrator finished recovery after `ms` (workflows and calls recovered, workflows skipped). */
  recovered: { pid: number; ms: number; workflows: number; calls: number; skipped: number };
  /** That orchestrator exits, and why (a crash records nothing; readers check the process too; older ones have no
   *  reason). `signal` names the signal, `error` is the clipped message. */
  "orchestrator-exit": { pid: number; reason?: "idle" | "restart" | "signal" | "error"; signal?: string; error?: string };
}
export type EntryOf<T extends keyof EntryFields> = Entry<T> & EntryFields[T];
/** Narrow an entry to its type's fields (their shape is the writer's contract, not checked at runtime). */
export function isEntry<T extends keyof EntryFields>(e: Entry, type: T): e is EntryOf<T> { return e.type === type; }
/** P15: the attention entries of a journal, of one item id when given (each revision of an item is an entry). */
export function attentionEntries(entries: readonly Entry[], id?: string): EntryOf<"attention">[] {
  return entries.filter((e): e is EntryOf<"attention"> => isEntry(e, "attention") && (id === undefined || e.item.id === id));
}

export interface JournalHandle {
  readonly path: string;
  /** All committed entries (torn tail already truncated on open). */
  entries(): readonly Entry[];
  /** Append + fsync. Resolves only when durable. Single writer per file (caller holds authority). */
  append<T extends string>(type: T, fields: Record<string, unknown>): Promise<Entry<T>>;
  close(): Promise<void>;
  /** True once close() was called; owners that outlive a workflow (the executor sweep) skip closed handles. */
  readonly closed?: boolean;
  /** The committed entries without a copy (the live, append-only array; read it, never change it). */
  committed?(): readonly Entry[];
  /** Called after each durable append (one listener: the orchestrator's event pump). */
  onAppend?: (() => void) | undefined;
  /** Set by the owner when it expects no appends soon (a finished workflow): the descriptor closes shortly after the
   *  last append and the next append reopens it. Entries stay readable either way. */
  resting?: boolean;
  /** Whether the handle holds its file descriptor now. */
  readonly descriptorOpen?: boolean;
  /** False while a lazily opened handle has not decoded its file (see openLazyJournal): entries(), committed() and
   *  append() decode it first. Absent or true: the entries are in memory. */
  readonly loaded?: boolean;
  /** How many entries the journal has, without decoding a lazy handle. */
  count?(): number;
}

// ---------------------------------------------------------------------------
// Requests (A3, A4; spec §2, P3, P5, P6, P38)
// ---------------------------------------------------------------------------

export type RequestKind =
  // to orchestrator from main/cli
  | "run" | "send" | "stop" | "revise" | "resume" | "drain" | "prune" | "restart"
  // orchestrator to child (forwarded or own)
  | "task" | "steer" | "notify" | "follow-up" | "answer" | "model" | "continue" | "withdraw"
  // evaluator to orchestrator
  | "call" | "emit";

export interface Conditions {
  /** Resolve only after this rid (admitted earlier at the same recipient) has a terminal resolution. V5. */
  after?: Rid;
  /** Application requires this workflow revision / evaluator incarnation to be current. V3. */
  epoch?: string;
  /** Answer application (an `answer`, or a `continue` resuming a hibernated asker) requires this question revision to
   *  be open: asked by the call, current, not answered or superseded. V4. */
  qid?: Qid;
  rev?: number;
}

/** Immutable request envelope. Published as `<inbox>/<rid>.json` (no-replace). */
export interface Request<B = unknown> {
  rid: Rid;
  from: SenderId;
  /** "orch" or a CallId. */
  to: string;
  /** Per (from,to) sequence, 1,2,3... Recipient admits in sseq order and holds on gaps (P5). */
  sseq: number;
  kind: RequestKind;
  cond?: Conditions;
  body: B;
}

export type Resolution =
  | { rid: Rid; status: "applied"; result?: unknown }
  | { rid: Rid; status: "rejected"; reason: string };

// ---------------------------------------------------------------------------
// Child session entries (pi session file is the child's log; P4, P8, P23, P24)
// customType values written by the session agent. All carry details/data as below.
// ---------------------------------------------------------------------------

/** P28: the errors the child's own `ask` ends with when its session shuts down or its run is aborted. Such a result is
 *  no answer: recovery treats the ask as cut off while waiting, like one with no result. */
export const ASK_CUT = { shutdown: "Session shut down", aborted: "Ask aborted" } as const;
export const CT = {
  admitted: "dsa-admitted",    // custom: { rid, from, sseq, hash, kind } — lifecycle admission record (kernel DecisionRecord)
  exec: "dsa-exec",            // custom: { exec } — start of an execution segment
  msg: "dsa-msg",              // custom_message: details { rid, kind, from } — applied request (receipt)
  rejected: "dsa-rejected",    // custom: { rid, reason }
  withdrawn: "dsa-withdrawn",  // custom: { rid, rids } — tombstones AND the withdraw request's receipt (rebuild: withdrawn{rids} + applied{rid})
  question: "dsa-question",    // custom: { qid, rev, question }
  report: "dsa-report",        // custom: { exec, outcome, data?, artifacts? }
  modelReady: "dsa-model-ready", // custom: { exec, selected, model, virtual } - canonical model activated before delivery
  modelUnavailable: "dsa-model-unavailable", // custom: { exec, selected, actual, reason } - no request may follow
  exhausted: "dsa-exhausted-text", // custom: { exec, provider, text } — XP1 matched quota text, clipped to 200 characters
  exactMismatch: "dsa-exact-mismatch", // custom: { exec, error } — EX4: the request was not sent (provider/model/api differ)
  exactRebuilt: "dsa-exact-rebuilt", // custom: { exec, reason } — EX5: the exact call is rebuilt as a fork
  model: "dsa-model",          // custom: { rid, provider, model } — model change receipt
  attention: "dsa-attention",  // custom_message (main session): details { items: {id, rev}[] }
  budget: "dsa-budget",        // custom: { exec, usage } — the child refused its next provider request: per-call budget reached (P31b)
  note: "dsa-note",            // custom_message (main session), never triggers a turn
} as const;

// ---------------------------------------------------------------------------
// Orchestrator journal entries that OTHER domains read (snapshot only; never written by them).
// orchestrator.jsonl (user-level ledger) and w/<wid>/journal.jsonl (per workflow).
// ---------------------------------------------------------------------------

export const JT = {
  /** orchestrator.jsonl: { rid, wid, origin } — a `run` request was applied; origin = "main:<sessionId>". */
  created: "created",
  /** journal: { exec, call } — the current execution of `call` (last one wins). Launch gate P23. */
  exec: "exec",
  /** journal: { exec } — execution retired (A2). Launch gate P23. */
  fenced: "fenced",
  /** journal: { item: AttentionItem } — an attention item for the origin session (P15). */
  attention: "attention",
  /** journal: { id, rev, resolution } — the item is resolved; never present it as open again. */
  attentionResolved: "attention-resolved",
  /** journal: { call, exec, result: CallResult } — terminal seal (V2). */
  sealed: "sealed",
  /** journal: { status: "done"|"failed"|"parked"|"stopped", result?, error? } — workflow terminal (starter: no JT.done = pending). */
  done: "workflow-done",
  /** orchestrator.jsonl lifecycle records for requests addressed to "orch" (kernel DecisionRecord shapes):
   *  admitted { rid, from, sseq, hash, kind } · applied { rid } · rejected { rid, reason } · withdrawn { rid, rids }.
   *  Senders read them (snapshot) to learn terminal resolution and call Outbox.markResolved. */
  admitted: "admitted",
  applied: "applied",
  rejected: "rejected",
  withdrawn: "withdrawn",
} as const;

// ---------------------------------------------------------------------------
// Request bodies addressed to the orchestrator (to: "orch"). Paths are absolute (resolved by the sender).
// ---------------------------------------------------------------------------

export interface RunBody {
  /** Working directory of the origin session. */
  cwd: string;
  /** Exactly one of: workflow (script file), source (inline script), tasks, chain, call (single subagent). */
  workflow?: string;
  source?: string;
  tasks?: (CallSpec & { key?: string })[];
  chain?: (CallSpec & { key?: string })[];
  call?: CallSpec & { key?: string };
  args?: unknown;
  /** Declared inputs: name -> absolute file path; copied into pinned/ at admission, served by runs.input(name). */
  inputs?: Record<string, string>;
  name?: string;
  /** Workflow usage budget (P31a, upstream usageBudget): once reached, new dispatches and continuations are refused. */
  usageBudget?: { tokens?: number; costUsd?: number };
  /** Spawn budget override (P36, upstream maxSubagentSpawnsPerRun); default K11 = 300. */
  maxCalls?: number;
  /** Origin session for `context: "fork"` (P33): its branch up to `leafId` is pinned at admission. For
   *  `context: "exact"` (EX2) the origin's session id names the capture that is pinned at admission. */
  origin?: { sessionFile: string; leafId?: string | null; sessionId?: string };
  /** Caller labels (flat string map), part of the spec digest and echoed on every event of the workflow. */
  labels?: Record<string, string>;
  /** The pi session that shows this run as its own (SESSION_ID): the CLI takes it from --session or from $DSA_SESSION,
   *  which a pi session exports to the processes it starts. Display only: notices, questions' routing, pause on quit and
   *  restart grouping keep following the sender. Not part of the spec digest. */
  session?: string;
  /** Deliver a follow-up to this caller address each time the workflow ends (CLI --wake caller). */
  wake?: { to: string };
  /** Full DSA_CALL at submission; provenance only, excluded from spec_digest. */
  caller?: CallId;
}
/** kind "send": forwarded to a child (P7). cond.qid/rev required for answers. */
export interface SendBody {
  to: CallId | `${Wid}/${string}`;
  /** steer: next boundary (interrupts between turns); follow-up: only after the current run settles; answer; model.
   *  notify: like a steer on a running call, held while the call waits on its question; on a sealed call (or one that
   *  seals before it is delivered) a pending note (workflow journal `pending-note`) that the next follow-up carries. */
  kind: "steer" | "notify" | "follow-up" | "answer" | "model";
  message?: string;
  /** "provider/id[:thinking]". */
  model?: string;
  /** Provenance for display and notes (ui.md: user actions are journaled as coming from the user). */
  by?: "user" | "agent";
  /** The call that sent it through the CLI (its DSA_CALL): provenance only (`answered.by` = `call:<wid>/<key>`), not
   *  authority, and not part of spec_digest — the same request id sent from elsewhere is the same request. */
  caller?: CallId;
  /** One request of a send to several calls: the digest of the whole target list (see manyIds in src/requests.ts), so
   *  the same request id with another list is other content. Not shown to the call. */
  batch?: string;
}
/** kind "withdraw": withdraw the sender's own earlier requests (P6). */
export interface WithdrawBody { rids: Rid[] }
/** kind "stop": stop a workflow or one call. */
export interface StopBody { target: Wid | CallId }
/** kind "revise" (P14). */
export interface ReviseBody { wid: Wid; workflow?: string; source?: string; args?: unknown }
/** kind "resume": continue held or parked work — one workflow (`wid`), one session's (`origin`), or all. */
export interface ResumeBody { wid?: Wid; origin?: string }
/** kind "prune": archive finished workflows (done/failed/stopped, no open generation): the named one, or all that ended
 *  more than `olderThanDays` days ago. The workflow directory is removed; the orchestrator ledger keeps its identity. */
export interface PruneBody { wid?: Wid; olderThanDays?: number }
/** kind "drain": durable hold of the workflows that exist now — all of them, or only one session's (`origin`, e.g. when
 *  that pi quits) or one workflow (`wid`): no new dispatch and no continuation until `resume`. Running calls finish,
 *  unless `fence` (stop-all, quit): then their executions are fenced WITHOUT sealing, so journals stay resumable. */
export interface DrainBody { fence?: boolean; origin?: string; wid?: Wid }
/** kind "restart": exit the orchestrator so the installed version takes over (its successor starts at once and recovers
 *  every workflow). Refused with `busy: …` while a call has a live execution (a child process, or a gate running before
 *  its seal) unless the current execution set matches `token`: those executions are then fenced and resume on the
 *  successor. Calls waiting for a slot, for an answer (hibernated) or held by a drain do not block it; no new execution
 *  launches while it is decided. Old wire bodies with force:true are refused while live, never treated as a token. */
export type RestartInitiator = { call: string } | { origin: string } | { cli: { user: string; host: string; ppid: number; parent: string } };
export interface RestartBody { token?: string; reason?: string; initiator?: RestartInitiator }

// Request bodies addressed to a child (to: CallId), written by the orchestrator (own requests or P7 forwards).
/** kinds "task" | "steer" | "notify" | "follow-up" | "continue" | "answer": text shown to the model (answer: cond.qid/rev set). */
export interface MessageBody { message: string }
/** kind "model": parsed from "provider/id[:thinking]" by the orchestrator. */
/** `exec`: only that execution may apply it (a failover's switch); a later execution of the call rejects it as
 *  `stale-execution`, since its own launch already chose a model and holds that model's slot. */
export interface ModelBody { provider: string; model: string; thinking?: string; exec?: string }
/** Arguments of the child `report` tool (P24); `data` is validated against DSA_SCHEMA. */
export interface ReportArgs { outcome: "ok" | "failed"; summary?: string; data?: unknown }

/** AK1: optional metadata of a child ask; absent fields remain absent through every projection. */
export interface StructuredAskFields {
  decision_needed?: string;
  options?: { label: string; scope?: string; cost?: string; risk?: string; preferred?: boolean }[];
  facts?: string[];
  tried?: string[];
  classification_candidates?: { label: string; evidence?: string[]; unproven?: string[] }[];
}
export interface AskArgs extends StructuredAskFields { question: string }
export const ASK_FIELDS = ['decision_needed', 'options', 'facts', 'tried', 'classification_candidates'] as const;
/** Copy only present metadata, never inserting defaults into old records. */
export function askFields(value: StructuredAskFields): StructuredAskFields {
  return Object.fromEntries(ASK_FIELDS.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}
/** Parent-facing text; the stored question and machine-facing text remain unchanged. */
export function askText(value: StructuredAskFields, question: string): string {
  if (value.decision_needed === undefined) return question;
  return [value.decision_needed, ...(value.options ?? []).map((o, i) => `${i + 1}. ${o.label}${o.preferred ? ' (preferred)' : ''}`), question].join('\n');
}

export interface AttentionItem extends StructuredAskFields {
  id: string;
  rev: number;
  kind: "question" | "finished" | "stall" | "unknown" | "budget" | "conflict" | "environment";
  /** Human-readable one-liner shown to the main agent. */
  text: string;
  wid: Wid;
  call?: CallId;
  qid?: Qid;
  /** Child session file, for late refresh of question state (P15). */
  session?: string;
}

// ---------------------------------------------------------------------------
// Call spec and result (compat with pi-subagents runs.run; spec mapping table)
// ---------------------------------------------------------------------------

/** Per-call process-tree resource limits (global defaults in config.json `limits`, overridden per call). */
export interface ResourceLimits {
  /** Max total resident memory (RSS / WorkingSet) across the call's entire process tree, in MiB. */
  memoryMb?: number;
  /** Max concurrent processes in the call's process tree (prevents fork bombs / runaway spawns). */
  maxProcesses?: number;
  /** Max CPU usage across the call's process tree as a percentage of one CPU core (e.g. 200 = 2 cores). */
  cpuPercent?: number;
  /** Consecutive milliseconds a limit must stay exceeded before fencing (default: 5000). */
  graceMs?: number;
  /** When true, refuse to launch unless OS kernel hard limits (Linux cgroup v2 or Windows Job Object) cover the requested limits. */
  strict?: boolean;
}

/** Observed process-tree resource usage of one execution (checkpointed into `time` entries for status/UI). */
export interface ResourceStats {
  memoryMb: number;
  peakMemoryMb: number;
  processes: number;
  peakProcesses: number;
  cpuPercent?: number;
  peakCpuPercent?: number;
}

export interface CallSpec {
  /** Agent calls only; absent in a command call (see isCommandCall). */
  agent: string;
  /** Agent calls only; absent in a command call (see isCommandCall). */
  task: string;
  /** Command call: run this instead of an agent, without a model. An argv array is executed directly; a string runs
   *  through `/bin/sh -c`. A command call has no agent, task, model, tools, skills, schema, gate, output, isolation,
   *  context, budget or once; it takes cwd, timeoutMs (wall-clock from the start of the command), env, rerun, writer. */
  command?: string | string[];
  /** Command calls only: variables added to the orchestrator's environment (names starting with DSA_ are reserved). */
  env?: Record<string, string>;
  /** Command calls only: when the process is gone without an exit record (a machine restart), start it once more
   *  instead of sealing `unknown`. For idempotent commands such as waits. */
  rerun?: boolean;
  /** "provider/id[:thinking]" or a pool name. */
  model?: string;
  /** Models/providers/families excluded from selection (exact "provider/id[:thinking]", bare "provider" or "id", or "family:<token>"). */
  excludeModels?: string[];
  cwd?: string;
  /** Active-time budget (P18). */
  timeoutMs?: number;
  /** Relative path -> private artifact (P19); absolute -> best-effort publication. */
  output?: string;
  /** JSON schema for the report tool (P24). */
  schema?: unknown;
  gate?: string | { command: string; output?: "json"; schema?: unknown; timeoutMs?: number };
  isolation?: "none" | "worktree";
  context?: "fresh" | "fork" | "exact";
  budget?: { tokens?: number; costUsd?: number };
  /** Unknown tool effects park instead of continuing (P9). */
  once?: boolean;
  tools?: string[];
  skills?: string[];
  /** Writer lock: whether the call writes in its cwd's worktree. Default: its tools include edit or write (pi's default
   *  tools do). One writer per worktree runs at a time; false opts out (e.g. a reviewer writing its report elsewhere). */
  writer?: boolean;
  /** Per-call process-tree resource limits (merges over config.json `limits`). */
  limits?: ResourceLimits;
}

/** A command call (CallSpec.command): no agent, task or model at runtime even though the type declares them. */
export const isCommandCall = (spec: Pick<CallSpec, "command"> | undefined): boolean => spec?.command !== undefined;

export type CallStatus =
  | "ok" | "failed" | "stopped" | "timeout" | "budget" | "unknown" | "gate-failed" | "skipped" | "parked";

export interface CallResult {
  key: string;
  gen: number;
  status: CallStatus;
  /** true iff status === "ok". */
  ok: boolean;
  /** Full final text (legacy scripts parse its last line). Never truncated. */
  output: string;
  /** Structured report data, if a schema was declared. */
  data?: unknown;
  error?: string;
  usage?: { input: number; output: number; costUsd: number };
  artifacts?: string[];
}

// ---------------------------------------------------------------------------
// Evaluator messages (P10, P11): orchestrator <-> evaluator host, JSON lines over stdio.
// Every message names the workflow and evaluator incarnation; stale `ev` is ignored by both sides.
// ---------------------------------------------------------------------------

export type OrchToEval =
  | { t: "start"; wid: Wid; ev: number; scriptPath: string; args: unknown; inputs: Record<string, string> }
  | { t: "expose"; wid: Wid; ev: number; pos: number; result: CallResult }
  | { t: "value"; wid: Wid; ev: number; n: number; value: number }
  | { t: "stop"; wid: Wid; ev: number };

export type EvalToOrch =
  /** pos = 0-based index of this proposal in the script's proposal sequence. */
  | { t: "call"; wid: Wid; ev: number; pos: number; key: string; spec: CallSpec }
  | { t: "emit"; wid: Wid; ev: number; pos: number; value: unknown }
  /** Request a recorded nondeterministic value (n = 0-based index of such requests). */
  | { t: "need"; wid: Wid; ev: number; n: number; kind: "now" | "random" }
  /** Event loop drained while awaiting exposures: the replay frontier signal (P11). `exposed` = number of exposures
   *  this incarnation has applied so far; the frontier requires exposed >= number of logged exposures sent. */
  | { t: "idle"; wid: Wid; ev: number; exposed: number }
  | { t: "done"; wid: Wid; ev: number; result: unknown }
  | { t: "error"; wid: Wid; ev: number; error: string; kind: "script" | "limit" | "internal" };

// ---------------------------------------------------------------------------
// Platform (P22, P23; contracts C1-C4)
// ---------------------------------------------------------------------------

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** Opaque start-time token; (pid,start) identifies a process across pid reuse. */
  start: string;
  /** Value of DSA_EXEC in its environment, if readable and present. */
  tag?: string;
  /** Cumulative CPU time in ms, if available. */
  cpuMs?: number;
  /** Resident set size (RSS / WorkingSet) in bytes, if available. */
  rssBytes?: number;
}

export interface ProcessTable {
  list(): Promise<ProcInfo[]>;
}

export interface SpawnSpec {
  exec: ExecId;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Run `command` through the platform shell (Windows: cmd.exe, with Node's own quoting). */
  shell?: boolean;
  /** Windows: pass `args` verbatim to CreateProcessW without libuv re-quoting (for pre-quoted `cmd.exe /d /s /c "..."`). */
  windowsVerbatimArguments?: boolean;
}

export interface Spawned {
  pid: number;
  start: string;
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  exited: Promise<{ code: number | null; signal: string | null }>;
}

export interface Containment {
  /** Direct spawn (C3) with DSA_EXEC=<exec> injected (C1). */
  spawn(spec: SpawnSpec): Promise<Spawned>;
  /** One tracker scan: processes per exec (tagged, or descendants of known ones). Caller persists new ones. */
  scan(known: ReadonlyMap<ExecId, readonly ProcInfo[]>, options?: { maxAgeMs?: number; fresh?: boolean }): Promise<Map<ExecId, ProcInfo[]>>;
  /** Kill tagged + tracked processes of `exec`, rescan until empty. Resolves only when empty (or rejects on timeout). */
  fence(exec: ExecId, tracked: readonly ProcInfo[], opts?: { timeoutMs?: number }): Promise<void>;
}

export interface LockHandle {
  release(): Promise<void>;
}

export interface OsLock {
  /** Non-blocking; null if held by a live process. Released by the OS when the holder dies (C4). */
  tryAcquire(path: string): Promise<LockHandle | null>;
}

// ---------------------------------------------------------------------------
// Environment variables passed to children (child session agent reads them)
// ---------------------------------------------------------------------------

export const ENV = {
  home: "DSA_HOME",       // state root, default ~/.pi/durable-subagents
  exec: "DSA_EXEC",       // ExecId; presence switches the extension into child mode
  call: "DSA_CALL",       // CallId
  inbox: "DSA_INBOX",     // absolute path of this call's inbox dir
  journal: "DSA_JOURNAL", // absolute path of the workflow journal (read-only snapshot for the launch gate)
  schema: "DSA_SCHEMA",   // absolute path of report JSON schema, if any
  askRequireDecision: "DSA_ASK_REQUIRE_DECISION", // execution-start snapshot of config.askRequireDecision (default false)
  budget: "DSA_BUDGET",   // JSON {tokens?, costUsd?}: per-call budget; the child refuses the next provider request once reached (P31b)
  model: "DSA_MODEL",     // "provider/id" the executor holds a slot for; the child re-applies it if pi started without it (C8)
  exhaustedPatterns: "DSA_EXHAUSTED_PATTERNS", // JSON provider -> regex strings, snapshotted at execution start (XP1)
  exactCapture: "DSA_EXACT_CAPTURE", // path of the pinned parent capture of an exact child (EX2)
  exactTools: "DSA_EXACT_TOOLS", // JSON array of the tool names an exact child may run (EX3/EX4)
  orchestratorLaunch: "DSA_ORCHESTRATOR_LAUNCH", // sentinel set by launchOrchestrator so a mislaunched pi refuses to recurse (#11)
} as const;
