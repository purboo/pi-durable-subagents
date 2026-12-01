// The subagents tool's parameter schema. Kept apart from tool.ts because it needs the optional pi peer
// package, which the CLI (sharing tool.ts) must not import: it runs from the package directory.
import { Type } from "@earendil-works/pi-ai";

const stepsDoc = "Call specs {agent, task, model?, excludeModels?, cwd?, timeoutMs?, output?, schema?, gate?, isolation?, context?, budget?, limits?, once?, tools?, skills?, writer?, key?} " +
  "or command specs {command, cwd?, timeoutMs?, limits?, env?, rerun?, writer?, key?}; " +
  "each call is addressed as '<wid>/<key>', where key is the step's own unique key or else 'tasks:<i>' / 'chain:<i>'.";

export const parameters = Type.Object({
  action: Type.Optional(Type.Union(["run", "agents", "send", "stop", "revise", "status", "resume", "drain", "restart"].map(v => Type.Literal(v)))),
  workflow: Type.Optional(Type.String()), source: Type.Optional(Type.String()), args: Type.Optional(Type.Unknown()),
  tasks: Type.Optional(Type.Array(Type.Any(), { description: `Parallel calls. ${stepsDoc}` })),
  chain: Type.Optional(Type.Array(Type.Any(), { description: `Sequential calls ({previous} = previous output). ${stepsDoc}` })),
  agent: Type.Optional(Type.String()), task: Type.Optional(Type.String()), model: Type.Optional(Type.String()),
  excludeModels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Models, providers, or families (family:<token>) excluded from selection for this call (or default for tasks/chain steps)." })),
  command: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "A command call instead of agent+task: an argv array runs a program (PATH lookup, no shell: a builtin is not a builtin), a string runs through /bin/sh -c. No model or slot; it survives restarts. Result data {exitCode, signal, durationMs}, output = the last 16 KiB of stdout+stderr." })),
  env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Command calls: variables added to the environment (DSA_* reserved)." })),
  rerun: Type.Optional(Type.Boolean({ description: "Command calls: start the command once more when it vanished without an exit record (machine restart) instead of sealing unknown; for idempotent commands." })),
  cwd: Type.Optional(Type.String({ description: "Run directory (default: this session's). Relative workflow, inputs and call cwd paths resolve against it." })),
  to: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "send: '<wid>/<key>', or a list of them for steer, notify, follow-up and model (one request per call; answer takes one)." })),
  kind: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("notify"), Type.Literal("follow-up"), Type.Literal("answer"), Type.Literal("model")])),
  message: Type.Optional(Type.String()), qid: Type.Optional(Type.String()), rev: Type.Optional(Type.Integer({ minimum: 1 })),
  replaces: Type.Optional(Type.Array(Type.String())), target: Type.Optional(Type.String()), wid: Type.Optional(Type.String()),
  usageBudget: Type.Optional(Type.Object({ tokens: Type.Optional(Type.Number()), costUsd: Type.Optional(Type.Number()) })),
  maxCalls: Type.Optional(Type.Integer({ minimum: 1 })), inputs: Type.Optional(Type.Record(Type.String(), Type.String())),
  name: Type.Optional(Type.String()),
  labels: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "run: your labels, e.g. {node, attempt}: at most 32 keys [A-Za-z0-9_.:-]{1,64}, string values of at most 256 characters, 4096 bytes of JSON; part of the request's content (spec_digest), shown by describe and on its events." })),
  timeoutMs: Type.Optional(Type.Number({ description: "Per-call limit on active time in milliseconds (a number; a command call: wall-clock time since it started). Omit unless a hard limit is needed; prefer budgets." })),
  limits: Type.Optional(Type.Object({
    memoryMb: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Max resident memory (MiB) across the call's process tree." })),
    maxProcesses: Type.Optional(Type.Integer({ minimum: 1, description: "Max concurrent processes in the call's process tree." })),
    cpuPercent: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Max CPU usage across the call's process tree (% of one core, e.g. 200 = 2 cores)." })),
    graceMs: Type.Optional(Type.Number({ minimum: 0, description: "Consecutive ms a limit may be exceeded before fencing (default 5000)." })),
    strict: Type.Optional(Type.Boolean({ description: "Refuse to launch if OS kernel hard limits (Linux cgroup v2 / Windows Job Object) are unavailable." })),
  }, { additionalProperties: false, description: "Per-call process-tree resource limits (overrides config.json limits)." })),
  key: Type.Optional(Type.String({ description: "A single agent/task run: the call's key. status with wid: that call's full result." })),
  tail: Type.Optional(Type.Integer({ minimum: 1, description: "status with wid: the last N lines of each call's result (unclipped, at most 4000 characters per call)." })),
  grep: Type.Optional(Type.String({ description: "status with wid: only the lines of each call's result matching this case-sensitive JS regular expression, run in-process: avoid nested quantifiers such as (a+)+; it tests the first 2000 characters of a line and the last 5000 lines (with tail: grep first, then the last N)." })),
  full: Type.Optional(Type.Boolean({ description: "status: with wid, the complete workflow detail including every output." })),
  force: Type.Optional(Type.Union([Type.String(), Type.Boolean()], { description: "restart: the token shown by a refusal. Show the user the list and obtain explicit approval first; boolean true is refused. Subagents cannot force a restart (an environment-based rail against accidents, not a security boundary)." })),
  reason: Type.Optional(Type.String({ description: "restart: non-empty reason, at most 500 characters; required with force." })),
  request: Type.Optional(Type.String({ description: "run/send/stop: your own request id (1-124 chars [A-Za-z0-9][A-Za-z0-9._:-]*) making a retry safe: the same id with the same content gets the first outcome; other content is refused (request-conflict)." })),
}, { additionalProperties: true });
