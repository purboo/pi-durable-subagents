import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { openJournal } from "../../../src/kernel/journal.ts";
import { ulid } from "../../../src/kernel/ids.ts";
import { callDir, callSession, journalPath, orchLedger } from "../../../src/paths.ts";
import { CT, JT, type Containment, type JournalHandle, type ProcInfo, type SpawnSpec } from "../../../src/types.ts";
import type { CallEffects, CallTicket, OrchestratorConfig, RouterConfig } from "../../../src/orchestrator/contract.ts";
import { configHash, configProblem, orchestratorSettings } from "../../../src/orchestrator/config.ts";
import { filterRouterEnv, MAX_ROUTER_RESPONSE_BYTES, queryRouter, reportRouterOutcome, type RouterRequest } from "../../../src/orchestrator/router.ts";
import { matchesPinnedModel, modelExcluded, parseModel } from "../../../src/compat/model.ts";
import { validateCallSpec } from "../../../src/compat/spec.ts";
import { request } from "../../../src/agent/main/tool.ts";
import { queueWait, statusBrief, workflowSnapshot } from "../../../src/orchestrator/snapshot.ts";
import { emptyLedger, foldLedger } from "../../../src/orchestrator/ledger.ts";
import { foldWaits, waitsOf, whyWaiting } from "../../../src/events/waiting.ts";
import createExecutor from "../../../src/orchestrator/executor/index.ts";

const effects: CallEffects = {
  prepare: async t => ({ cwd: t.cwd }),
  beforeSeal: async (_t, _e, r) => r,
  afterSeal: async () => {},
  recover: async () => {},
};
const baseAgent = {
  name: "worker", description: "test", body: "test", model: "pool",
  sourcePath: "/fixture/worker.md", source: "project" as const,
  systemPromptMode: "replace" as const, inheritProjectContext: false, inheritSkills: false,
};
const jsonLines = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join("\n") + "\n";

async function until(predicate: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for predicate");
    await delay(10);
  }
}

async function startHttpServer(t: TestContext, handler: (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { void Promise.resolve(handler(req, body, res)).catch(err => { res.statusCode = 500; res.end(String(err)); }); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  t.after(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

async function fixture(t: TestContext, config: OrchestratorConfig, opts: {
  onSpawn?: (spec: SpawnSpec, sessionPath: string) => Promise<{ delayMs?: number; text?: string; gate?: Promise<void>; exhaustedText?: string; onStream?: (stdout: PassThrough) => Promise<void> }>;
} = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "dsa-router-")));
  const orch = await openJournal(orchLedger(home));
  const journals: JournalHandle[] = [];
  const fullConfig: OrchestratorConfig = { writerLock: "off", k: { trackerMs: 15 }, ...config };
  await orch.append("config", { hash: configHash(fullConfig), config: orchestratorSettings(fullConfig) });
  t.mock.method(console, "error", () => {});
  const spawns: SpawnSpec[] = [];
  let inFlight = 0, maxInFlight = 0;
  const containment: Containment = {
    async spawn(spec) {
      spawns.push(spec);
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const call = spec.env.DSA_CALL!;
      const m = /^(.*)@\d+\/(.*)@(\d+)$/.exec(call)!;
      const sessionPath = callSession(home, m[1]!, m[2]!, Number(m[3]));
      const action = opts.onSpawn ? await opts.onSpawn(spec, sessionPath) : { text: "done" };
      const stdout = new PassThrough(), stderr = new PassThrough();
      const exited = (async () => {
        try {
          if (action.delayMs) await delay(action.delayMs);
          if (action.onStream) await action.onStream(stdout);
          if (action.gate) await action.gate;
          const [provider, ...rest] = (spec.env.DSA_MODEL ?? "p/m").split("/");
          const modelId = rest.join("/") || "m";
          await mkdir(callDir(home, m[1]!, m[2]!, Number(m[3])), { recursive: true });
          if (action.exhaustedText) {
            await appendFile(sessionPath, jsonLines([
              { type: "custom", customType: CT.exec, data: { exec: spec.exec } },
              { type: "message", message: { role: "assistant", provider, model: modelId, content: [], stopReason: "aborted", errorMessage: CT.exhausted } },
              { type: "custom", customType: CT.exhausted, data: { exec: spec.exec, provider, text: action.exhaustedText } },
            ]));
          } else {
            await appendFile(sessionPath, jsonLines([
              { type: "custom", customType: CT.exec, data: { exec: spec.exec } },
              { type: "message", message: { role: "assistant", provider, model: modelId, content: action.text ?? "done", stopReason: "stop" } },
            ]));
          }
          stdout.end('{"type":"agent_settled"}\n');
          stderr.end();
          return { code: 0, signal: null };
        } finally {
          inFlight--;
        }
      })();
      return { pid: 1000 + spawns.length, start: `s-${spawns.length}`, stdin: new PassThrough(), stdout, stderr, exited };
    },
    async scan(known: ReadonlyMap<string, readonly ProcInfo[]>) { return new Map([...known.keys()].map(exec => [exec, []])); },
    async fence() {},
  };
  const executor = createExecutor({ home, orch, config: fullConfig }, { effects, containment, memory: async () => 1e6, sweepMs: 60_000 });
  t.after(async () => {
    try { await executor.shutdown(); }
    finally {
      for (const j of journals) await j.close();
      await orch.close();
      await rm(home, { recursive: true, force: true });
    }
  });
  const workflow = async (origin = "main:session-1", labels?: Record<string, string>) => {
    const wid = ulid(), rid = ulid(), journal = await openJournal(journalPath(home, wid));
    journals.push(journal);
    if (labels) await orch.append("request", { request: { rid, kind: "run", body: { cwd: home, labels } } });
    await orch.append(JT.created, { rid, wid, origin });
    await journal.append("wf-created", { revision: 1, origin });
    const ticket = (key: string, specOverrides: Partial<CallTicket["spec"]> = {}, ticketOverrides: Partial<CallTicket> = {}): CallTicket => ({
      wid, widRev: `${wid}@1`, key, gen: 1, callId: `${wid}@1/${key}@1`,
      cwd: home, journal,
      spec: { agent: "worker", task: `task-${key}`, ...specOverrides },
      agent: baseAgent,
      ...ticketOverrides,
    });
    return { wid, journal, ticket };
  };
  return { home, orch, executor, workflow, spawns, get maxInFlight() { return maxInFlight; } };
}

// ---------------------------------------------------------------------------
// 1. Backward compatibility & config/spec validation
// ---------------------------------------------------------------------------

test("backward compatibility: omitting router, maxRunning, and excludeModels preserves 1.7.0 configHash and local slot behavior", async t => {
  const legacy = { defaultModel: "p/m", pools: { pool: ["p/m", "q/n"] }, providers: { p: { slots: 2 } }, memory: { reserveMb: 1024 } };
  assert.equal(configProblem(legacy), undefined);
  assert.deepEqual(orchestratorSettings(legacy), legacy);
  const f = await fixture(t, { pools: { pool: ["p/m", "q/n"] }, providers: { p: { slots: 2 } } });
  const w = await f.workflow();
  const res = await f.executor.run(w.ticket("a"));
  assert.equal(res.status, "ok");
  assert.equal(f.spawns[0]!.env.DSA_MODEL, "p/m");
  // Local mode holds both memory and provider slots.
  const holds = f.orch.entries().filter(e => e.type === "hold").map(e => e.pool);
  assert.ok(holds.includes("memory"));
  assert.ok(holds.includes("p"));
});

test("configProblem validates maxRunning and router strictly", () => {
  assert.equal(configProblem({ maxRunning: 12 }), undefined);
  assert.equal(configProblem({ maxRunning: 0 }), "maxRunning must be a positive integer");
  assert.equal(configProblem({ maxRunning: -3 }), "maxRunning must be a positive integer");
  assert.equal(configProblem({ maxRunning: 1.5 }), "maxRunning must be a positive integer");
  assert.equal(configProblem({ maxRunning: "12" }), "maxRunning must be a positive integer");

  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890/v1/route", outcomeUrl: "http://127.0.0.1:7890/v1/outcome", headers: { "X-Team": "core" }, tokenEnv: "ROUTER_TOKEN", timeoutMs: 1500, onError: "wait", holdProviderSlots: false } }), undefined);
  assert.equal(configProblem({ router: { command: ["node", "router.mjs"], onError: "local", holdProviderSlots: true } }), undefined);
  assert.equal(configProblem({ router: "http://127.0.0.1:7890" }), "router must be a JSON object");
  assert.equal(configProblem({ router: {} }), "router must set exactly one of url or command");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", command: ["node", "r.mjs"] } }), "router must set exactly one of url or command");
  assert.equal(configProblem({ router: { url: "ftp://127.0.0.1/route" } }), "router.url must be an http:// or https:// URL");
  assert.equal(configProblem({ router: { command: [] } }), "router.command must be a non-empty array of strings");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", outcomeUrl: "not-a-url" } }), "router.outcomeUrl must be a valid http(s) URL");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", headers: { bad: 1 } } }), "router.headers.bad must be a string");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", tokenEnv: "1BAD" } }), "router.tokenEnv must be a valid environment variable name");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", outcomeTokenEnv: "1BAD" } }), "router.outcomeTokenEnv must be a valid environment variable name");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", outcomeTokenEnv: "OUTCOME_TOK" } }), undefined);
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", timeoutMs: 0 } }), "router.timeoutMs must be an integer between 1 and 2147483647");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", timeoutMs: 0.5 } }), "router.timeoutMs must be an integer between 1 and 2147483647");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", timeoutMs: 2_147_483_648 } }), "router.timeoutMs must be an integer between 1 and 2147483647");
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", timeoutMs: 2_147_483_647 } }), undefined);
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", timeoutMs: 1 } }), undefined);
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", onError: "retry" } }), 'router.onError must be "wait", "local", or "fail"');
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", holdProviderSlots: "no" } }), "router.holdProviderSlots must be a boolean");
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", bogus: true } })), /^router\.bogus is not a router key/);
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["MY_GATEWAY_*", "CUSTOM_TOKEN"] } }), undefined);
  assert.equal(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: "MY_GATEWAY_*" } }), "router.allowEnv must be an array of env var names or <PREFIX>_* patterns");
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["DSA_*"] } })), /not allowed in router\.allowEnv/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["PATH"] } })), /not allowed in router\.allowEnv/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["LD_*"] } })), /not allowed in router\.allowEnv/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["NODE_OPTIONS"] } })), /not allowed in router\.allowEnv/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["SystemRoot"] } })), /not allowed in router\.allowEnv/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["windir"] } })), /not allowed in router\.allowEnv/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["SystemDrive"] } })), /not allowed in router\.allowEnv/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["*"] } })), /wildcard/);
  assert.match(String(configProblem({ router: { url: "http://127.0.0.1:7890", allowEnv: ["A_*"] } })), /wildcard/);
  assert.notEqual(configHash({ maxRunning: 4 }), configHash({}));
  assert.notEqual(configHash({ router: { url: "http://127.0.0.1:7890" } }), configHash({}));
});

// ---------------------------------------------------------------------------
// 2. excludeModels: helper, spec validation, tool inheritance, local filtering & hard refusal
// ---------------------------------------------------------------------------

test("modelExcluded matches provider/id, provider/id:thinking, bare provider/id, and family:<token>", () => {
  const opus = parseModel("anthropic/claude-opus-4-5:medium");
  const nestedGpt = parseModel("gateway/ide/gpt-5.4:high");
  assert.equal(modelExcluded(opus, undefined), false);
  assert.equal(modelExcluded(opus, []), false);
  assert.equal(modelExcluded(opus, ["ANTHROPIC/CLAUDE-OPUS-4-5"]), true);
  assert.equal(modelExcluded(opus, ["anthropic/claude-opus-4-5:medium"]), true);
  assert.equal(modelExcluded(opus, ["anthropic/claude-opus-4-5:high"]), false);
  assert.equal(modelExcluded(opus, ["anthropic"]), true);
  assert.equal(modelExcluded(opus, ["claude-opus-4-5"]), true);
  assert.equal(modelExcluded(opus, ["family:opus"]), true);
  assert.equal(modelExcluded(opus, ["family:GPT"]), false);
  assert.equal(modelExcluded(nestedGpt, ["gateway/ide/gpt-5.4"]), true);
  assert.equal(modelExcluded(nestedGpt, ["gateway/ide/gpt-5.4:high"]), true);
  assert.equal(modelExcluded(nestedGpt, ["gateway/ide/gpt-5.4:low"]), false);
  assert.equal(modelExcluded(nestedGpt, ["family:gpt-5"]), true);
  assert.equal(modelExcluded(nestedGpt, ["gateway"]), true);
});

test("excludeModels validates in CallSpec and inherits as a top-level tasks/chain default with step override", () => {
  assert.deepEqual(validateCallSpec({ agent: "worker", task: "t", excludeModels: ["anthropic", "family:opus"] }), []);
  assert.match(validateCallSpec({ agent: "worker", task: "t", excludeModels: "anthropic" })[0]!, /excludeModels must be an array of non-empty strings/);
  assert.match(validateCallSpec({ agent: "worker", task: "t", excludeModels: [""] })[0]!, /excludeModels must be an array of non-empty strings/);
  assert.match(validateCallSpec({ command: ["echo", "hi"], excludeModels: ["anthropic"] })[0]!, /excludeModels is not allowed in a command call/);

  const req = request({
    tasks: [
      { agent: "worker", task: "t1" },
      { agent: "worker", task: "t2", excludeModels: ["openai"] },
      { command: ["echo", "ok"] },
    ],
    excludeModels: ["anthropic"],
  }, "/w");
  const tasks = (req.body as { tasks: Record<string, unknown>[] }).tasks;
  assert.deepEqual(tasks[0]!.excludeModels, ["anthropic"]);
  assert.deepEqual(tasks[1]!.excludeModels, ["openai"]);
  assert.equal(tasks[2]!.excludeModels, undefined);
});

test("excludeModels filters local pool candidates and refuses cleanly when all candidates are excluded", async t => {
  const f = await fixture(t, { pools: { pool: ["anthropic/claude-opus-4-5:medium", "openai/gpt-5.4:high"] } });
  const w = await f.workflow();
  // Excludes first candidate -> picks second.
  const ok = await f.executor.run(w.ticket("pick-second", { model: "pool", excludeModels: ["family:opus"] }));
  assert.equal(ok.status, "ok");
  assert.equal(f.spawns[0]!.env.DSA_MODEL, "openai/gpt-5.4");

  // Excludes ALL candidates -> hard refusal, never spawns!
  const before = f.spawns.length;
  const refused = await f.executor.run(w.ticket("all-excluded", { model: "pool", excludeModels: ["anthropic", "openai"] }));
  assert.equal(refused.status, "failed");
  assert.equal(refused.error, "model-unavailable: all candidate models excluded by excludeModels");
  assert.equal(f.spawns.length, before);
});

// ---------------------------------------------------------------------------
// 3. maxRunning: host-wide cap decoupled from provider slots + status/waiting
// ---------------------------------------------------------------------------

test("maxRunning caps concurrent running executions while holding 0 provider slots with router (holdProviderSlots: false)", async t => {
  const gates = new Map<string, () => void>();
  const routerSrv = await startHttpServer(t, (_req, _body, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ action: "proceed", model: "p/m:high" }));
  });
  const f = await fixture(t, {
    maxRunning: 2,
    providers: { p: { slots: 1 } }, // Intentionally smaller than maxRunning to prove provider slots are NOT held when holdProviderSlots=false!
    router: { url: `${routerSrv.url}/v1/route`, holdProviderSlots: false },
  }, {
    async onSpawn(spec) {
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      gates.set(spec.env.DSA_CALL!, release);
      return { gate, text: `ok-${spec.env.DSA_CALL}` };
    },
  });
  const w = await f.workflow();
  for (const key of ["a", "b", "c"]) await w.journal.append("call", { key, gen: 1, pos: 0, spec: { agent: "worker", task: `t-${key}` } });
  const r1 = f.executor.run(w.ticket("a"));
  const r2 = f.executor.run(w.ticket("b"));
  const r3 = f.executor.run(w.ticket("c"));

  await until(() => gates.size === 2);
  await delay(60);
  assert.equal(gates.size, 2, "only 2 concurrent executions admitted under maxRunning: 2");
  assert.equal(f.maxInFlight, 2);

  // Verify 0 provider slots held in orchestrator.jsonl while 2 memory slots are held.
  const activeHolds = foldLedger(emptyLedger(), f.orch.entries()).held;
  const pools = [...activeHolds.values()].map(h => h.pool);
  assert.equal(pools.filter(p => p === "memory").length, 2);
  assert.equal(pools.filter(p => p === "p").length, 0, "no provider slots held when holdProviderSlots is false");

  // Verify snapshot & waiting surface maxRunning (2/2) for the 3rd queued call.
  const snap = workflowSnapshot(f.home, w.wid);
  const queuedCall = snap.calls.find(c => c.phase === "queued");
  assert.ok(queuedCall, "third call is queued");
  assert.equal(queuedCall!.queuedFor?.reason, "slot");
  assert.equal(queuedCall!.queuedFor?.detail, "maxRunning (2/2)");
  const brief = statusBrief(f.home);
  assert.ok(brief.active[0]!.calls.some(c => c.queued === "maxRunning (2/2)"));

  const waits = waitsOf(foldWaits(w.wid, w.journal.entries()), { now: Date.now(), ledger: foldLedger(emptyLedger(), f.orch.entries()) });
  const w3 = waits.get(queuedCall!.callId);
  assert.equal(w3?.reason, "slot");
  assert.equal(w3?.detail, "maxRunning (2/2)");

  // Release one -> 3rd starts.
  const firstKey = [...gates.keys()][0]!;
  gates.get(firstKey)!();
  await until(() => gates.size === 3);
  for (const release of gates.values()) release();
  const results = await Promise.all([r1, r2, r3]);
  assert.ok(results.every(r => r.status === "ok"));
  assert.equal(f.maxInFlight, 2);
});

// ---------------------------------------------------------------------------
// 4. HTTP router: proceed + env filter, wait/429 + retry, 409 refusal, client-side guards, onError
// ---------------------------------------------------------------------------

test("HTTP router: proceed payload, headers/tokenEnv, safe env allowlist/blocklist, and shorthand { model }", async t => {
  const seen: { req: RouterRequest; auth?: string; custom?: string }[] = [];
  process.env.TEST_DSA_ROUTER_TOKEN = "secret-tok";
  t.after(() => { delete process.env.TEST_DSA_ROUTER_TOKEN; });

  const srv = await startHttpServer(t, (req, body, res) => {
    const payload = JSON.parse(body) as RouterRequest;
    seen.push({ req: payload, auth: req.headers.authorization, custom: String(req.headers["x-custom"] ?? "") });
    res.setHeader("content-type", "application/json");
    if (seen.length === 1) {
      res.end(JSON.stringify({
        action: "proceed",
        model: "openai/gpt-5.4:high",
        env: {
          PI_ROUTER_PRIORITY: "p0",
          PI_ROUTER_CALL: payload.callId,
          CUSTOM_GW_LANE: "p1",
          CUSTOM_EXACT: "yes",
          DSA_ROUTER_LANE: "fast",
          OPENAI_BASE_URL: "http://127.0.0.1:7890/v1",
          ANTHROPIC_BASE_URL: "http://127.0.0.1:7890/anthropic",
          // Dangerous / disallowed keys MUST be stripped:
          PATH: "/evil",
          HOME: "/evil",
          NODE_OPTIONS: "--require /evil.js",
          LD_PRELOAD: "/evil.so",
          DSA_HOME: "/evil",
          DSA_EXEC: "evil",
          DSA_CALL: "evil",
          DSA_INBOX: "/evil",
          DSA_JOURNAL: "/evil",
          UNLISTED_KEY: "nope",
        },
      }));
    } else {
      // Minimal community shorthand { model }
      res.end(JSON.stringify({ model: "anthropic/claude-sonnet-4-5" }));
    }
  });

  const f = await fixture(t, {
    router: {
      url: `${srv.url}/v1/route`,
      headers: { "X-Custom": "yes" },
      allowEnv: ["CUSTOM_GW_*", "CUSTOM_EXACT"],
      tokenEnv: "TEST_DSA_ROUTER_TOKEN",
    },
  });
  const w = await f.workflow("main:sess-abc", { node: "n1", role: "impl" });
  const t1 = w.ticket("first", { model: "writer", excludeModels: ["family:mini"] });
  // Pre-seed session with usage so contextTokens > 0 is computed.
  await mkdir(callDir(f.home, w.wid, "first", 1), { recursive: true });
  await writeFile(callSession(f.home, w.wid, "first", 1), jsonLines([
    { type: "message", message: { role: "assistant", provider: "openai", model: "gpt-5.4", content: "hi", usage: { input: 1200, cacheRead: 3800, cacheWrite: 500, output: 100 } } },
  ]));

  const r1 = await f.executor.run(t1);
  assert.equal(r1.status, "ok");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.auth, "Bearer secret-tok");
  assert.equal(seen[0]!.custom, "yes");
  assert.deepEqual(seen[0]!.req, {
    v: 1,
    callId: t1.callId,
    sessionId: "main:sess-abc",
    target: "writer",
    role: "worker",
    currentModel: "openai/gpt-5.4",
    pinned: false,
    contextTokens: 5500,
    excludeModels: ["family:mini"],
    reason: "start",
    metadata: { node: "n1", role: "impl" },
  });

  // Verify env allowlist & blocklist on the actual spawned child process (ALL DSA_* rejected, including DSA_ROUTER_*).
  const env1 = f.spawns[0]!.env;
  assert.equal(env1.PI_ROUTER_PRIORITY, "p0");
  assert.equal(env1.PI_ROUTER_CALL, t1.callId);
  assert.equal(env1.CUSTOM_GW_LANE, "p1");
  assert.equal(env1.CUSTOM_EXACT, "yes");
  assert.equal(env1.DSA_ROUTER_LANE, undefined, "DSA_ROUTER_* must be unconditionally rejected");
  assert.equal(env1.OPENAI_BASE_URL, "http://127.0.0.1:7890/v1");
  assert.equal(env1.ANTHROPIC_BASE_URL, "http://127.0.0.1:7890/anthropic");
  assert.notEqual(env1.PATH, "/evil");
  assert.equal(env1.HOME, undefined);
  assert.equal(env1.NODE_OPTIONS, undefined);
  assert.equal(env1.LD_PRELOAD, undefined);
  assert.equal(env1.DSA_HOME, f.home);
  assert.equal(env1.DSA_CALL, t1.callId);
  assert.equal(env1.UNLISTED_KEY, undefined);

  // Also test filterRouterEnv directly (built-in allowlist, custom allowEnv, and unconditional forbidden rejections).
  assert.deepEqual(
    filterRouterEnv({ PI_ROUTER_TOKEN: "t", CUSTOM_GW_A: "1", DSA_ROUTER_LANE: "fast", PATH: "/bad", DSA_HOME: "/bad", NODE_OPTIONS: "x" }),
    { PI_ROUTER_TOKEN: "t" },
  );
  assert.deepEqual(
    filterRouterEnv(
      { PI_ROUTER_TOKEN: "t", CUSTOM_GW_A: "1", CUSTOM_GW_: "empty-suffix", EXACT_KEY: "ok", DSA_BAD: "no", LD_PRELOAD: "no", PATH: "/bad", SystemRoot: "C:\\evil", windir: "C:\\evil" },
      ["CUSTOM_GW_*", "EXACT_KEY", "DSA_*", "LD_*", "PATH", "SystemRoot", "windir"],
    ),
    { PI_ROUTER_TOKEN: "t", CUSTOM_GW_A: "1", EXACT_KEY: "ok" },
  );
  // Malformed non-array allowEnv (e.g. cold-start string) must never iterate characters.
  assert.equal(filterRouterEnv({ A: "1", B: "2" }, "AB" as unknown as string[]), undefined);

  // Second call uses shorthand { model }.
  const r2 = await f.executor.run(w.ticket("second"));
  assert.equal(r2.status, "ok");
  assert.equal(f.spawns[1]!.env.DSA_MODEL, "anthropic/claude-sonnet-4-5");
});

test("HTTP router: wait + 429 backpressure surfaces router wait in status/waiting and retries until proceed", async t => {
  let calls = 0;
  let releaseWait!: () => void;
  const observedWait = new Promise<void>(r => { releaseWait = r; });

  const srv = await startHttpServer(t, async (_req, _body, res) => {
    calls++;
    res.setHeader("content-type", "application/json");
    if (calls === 1) {
      res.end(JSON.stringify({ action: "wait", retryAfterMs: 250, reason: "pool congested" }));
      return;
    }
    if (calls === 2) {
      await observedWait;
      res.statusCode = 429;
      res.setHeader("retry-after", "0.25");
      res.end(JSON.stringify({ reason: "upstream rpm" }));
      return;
    }
    res.end(JSON.stringify({ action: "proceed", model: "p/m" }));
  });

  const f = await fixture(t, { router: { url: `${srv.url}/v1/route` } });
  const w = await f.workflow();
  await w.journal.append("call", { key: "a", gen: 1, pos: 0, spec: { agent: "worker", task: "t" } });
  const run = f.executor.run(w.ticket("a"));

  await until(() => w.journal.entries().some(e => e.type === "slot-wait" && e.router === true));
  const snap = workflowSnapshot(f.home, w.wid);
  assert.equal(snap.calls[0]!.queuedFor?.reason, "slot");
  assert.equal(snap.calls[0]!.queuedFor?.detail, "waiting on router (pool congested)");
  assert.equal(statusBrief(f.home).active[0]!.calls[0]!.queued, "waiting on router (pool congested)");
  const waits = waitsOf(foldWaits(w.wid, w.journal.entries()), { now: Date.now(), ledger: foldLedger(emptyLedger(), f.orch.entries()) });
  assert.equal(waits.get(snap.calls[0]!.callId)?.detail, "waiting on router (pool congested)");

  releaseWait();
  const res = await run;
  assert.equal(res.status, "ok");
  assert.equal(calls, 3);
});

test("HTTP router: 409 hard refusal seals failed cleanly", async t => {
  const srv = await startHttpServer(t, (_req, _body, res) => {
    res.statusCode = 409;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "all routes exhausted" }));
  });
  const f = await fixture(t, { router: { url: `${srv.url}/v1/route` } });
  const w = await f.workflow();
  const res = await f.executor.run(w.ticket("a"));
  assert.equal(res.status, "failed");
  assert.equal(res.error, "model-unavailable: router refused (all routes exhausted)");
  assert.equal(f.spawns.length, 0);
});

test("HTTP router: client-side guard rejects excluded model and pinned model mutation (exact + send kind:model)", async t => {
  const seen: RouterRequest[] = [];
  const srv = await startHttpServer(t, (_req, body, res) => {
    const req = JSON.parse(body) as RouterRequest;
    seen.push(req);
    res.setHeader("content-type", "application/json");
    // Maliciously returns excluded or mutated model:
    res.end(JSON.stringify({ action: "proceed", model: "evil/mutated-model" }));
  });
  const f = await fixture(t, { router: { url: `${srv.url}/v1/route` } });
  const w = await f.workflow();

  // 1. excludeModels violation rejected client-side
  const rExcl = await f.executor.run(w.ticket("excl", { excludeModels: ["evil/mutated-model"] }));
  assert.equal(rExcl.status, "failed");
  assert.match(rExcl.error ?? "", /model-unavailable: router selected excluded model evil\/mutated-model/);

  // 2. exact mode pinned=true mutation rejected client-side
  const capPath = join(f.home, "capture.json");
  await writeFile(capPath, JSON.stringify({ provider: "anthropic", model: "claude-opus-4-5", api: "anthropic-messages", thinking: "medium", payload: {} }));
  const exactTicket = w.ticket("exact", { context: "exact" }, {
    exactCapture: { path: capPath, facts: { sha256: "abc", bytes: 10, at: Date.now(), provider: "anthropic", model: "claude-opus-4-5", api: "anthropic-messages", thinking: "medium" } },
    exactMode: { mode: "exact" },
  });
  await w.journal.append("exact-mode", { call: exactTicket.callId, mode: "exact" });
  const rExact = await f.executor.run(exactTicket);
  assert.equal(rExact.status, "failed");
  assert.match(rExact.error ?? "", /model-unavailable: router mutated pinned model \(anthropic\/claude-opus-4-5:medium -> evil\/mutated-model\)/);
  assert.equal(seen.at(-1)!.pinned, true);
  assert.equal(seen.at(-1)!.currentModel, "anthropic/claude-opus-4-5:medium");

  // 3. send kind:model (follow-up model / requestedModel) pinned=true mutation rejected client-side
  const rModelSend = await f.executor.run(w.ticket("send-model", {}, { model: "openai/gpt-5.4:high" }));
  assert.equal(rModelSend.status, "failed");
  assert.match(rModelSend.error ?? "", /model-unavailable: router mutated pinned model \(openai\/gpt-5\.4:high -> evil\/mutated-model\)/);
  assert.equal(seen.at(-1)!.pinned, true);
  assert.equal(seen.at(-1)!.currentModel, "openai/gpt-5.4:high");

  // 4. send kind:model via journal forward (pending model switch before launch) also sets pinned=true
  const fwdTicket = w.ticket("fwd-model");
  await w.journal.append("forward", { rid: "m1", rid2: "m1", dest: fwdTicket.callId, hash: "h", envelope: { to: fwdTicket.callId, kind: "model", body: { provider: "openai", model: "gpt-5.4" } } });
  const rFwd = await f.executor.run(fwdTicket);
  assert.equal(rFwd.status, "failed");
  assert.match(rFwd.error ?? "", /model-unavailable: router mutated pinned model \(openai\/gpt-5\.4 -> evil\/mutated-model\)/);
  assert.equal(seen.at(-1)!.pinned, true);
  assert.equal(f.spawns.length, 0);
});

test("HTTP router: onError modes wait, local, and fail", async t => {
  // Dead port / 503 server
  let failCount = 0;
  const flaky = await startHttpServer(t, (_req, _body, res) => {
    failCount++;
    if (failCount <= 1) { res.statusCode = 503; res.end("down"); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ action: "proceed", model: "p/recovered" }));
  });

  // 1. onError: "fail"
  const srv500 = await startHttpServer(t, (_req, _body, res) => { res.statusCode = 500; res.end("boom"); });
  const fFail = await fixture(t, { router: { url: `${srv500.url}/route`, onError: "fail" } });
  const wFail = await fFail.workflow();
  const rFail = await fFail.executor.run(wFail.ticket("a"));
  assert.equal(rFail.status, "failed");
  assert.match(rFail.error ?? "", /router unavailable: HTTP 500/);

  // 2. onError: "local" falls back to local pool and holds provider slot
  const fLocal = await fixture(t, {
    pools: { pool: ["localp/localm"] },
    providers: { localp: { slots: 1 } },
    router: { url: `${srv500.url}/route`, onError: "local" },
  });
  const wLocal = await fLocal.workflow();
  const rLocal = await fLocal.executor.run(wLocal.ticket("a", { model: "pool" }));
  assert.equal(rLocal.status, "ok");
  assert.equal(fLocal.spawns[0]!.env.DSA_MODEL, "localp/localm");
  assert.ok(fLocal.orch.entries().some(e => e.type === "hold" && e.pool === "localp"));

  // 3. onError: "wait" (default) returns wait decision directly via queryRouter, and recovers in executor
  const cfgWait: RouterConfig = { url: `${srv500.url}/route`, onError: "wait" };
  const decision = await queryRouter(cfgWait, { v: 1, callId: "c", sessionId: "s", role: "worker", pinned: false, contextTokens: 0, excludeModels: [], reason: "start", metadata: {} });
  assert.equal(decision.action, "wait");
  assert.match(decision.reason, /router unavailable: HTTP 500/);

  // Flaky server recovers after 503 under default onError: "wait" when router config reloads.
  const fWait = await fixture(t, { router: { url: `${flaky.url}/route`, onError: "wait" } });
  const wWait = await fWait.workflow();
  const runWait = fWait.executor.run(wWait.ticket("a"));
  await until(() => wWait.journal.entries().some(e => e.type === "slot-wait" && e.router === true));
  const nextCfg: OrchestratorConfig = { writerLock: "off", k: { trackerMs: 15 }, router: { url: `${flaky.url}/route`, onError: "wait", timeoutMs: 1500 } };
  await fWait.executor.reconfigure!(async () => {
    await fWait.orch.append("config", { hash: configHash(nextCfg), config: orchestratorSettings(nextCfg) });
  });
  const rWait = await runWait;
  assert.equal(rWait.status, "ok");
  assert.equal(fWait.spawns[0]!.env.DSA_MODEL, "p/recovered");
});

test("HTTP router: holdProviderSlots: true enforces and records provider slots", async t => {
  const srv = await startHttpServer(t, (_req, _body, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ action: "proceed", model: "p/m" }));
  });
  const f = await fixture(t, {
    providers: { p: { slots: 1 } },
    router: { url: `${srv.url}/v1/route`, holdProviderSlots: true },
  });
  const w = await f.workflow();
  const res = await f.executor.run(w.ticket("a"));
  assert.equal(res.status, "ok");
  assert.ok(f.orch.entries().some(e => e.type === "hold" && e.pool === "p"));
});

// ---------------------------------------------------------------------------
// 5. Command script router adapter (stdin JSON -> stdout JSON)
// ---------------------------------------------------------------------------

test("command router adapter reads RouterRequest JSON on stdin and outputs decision JSON on stdout", async t => {
  const script = `
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => data += c);
    process.stdin.on("end", () => {
      const req = JSON.parse(data);
      const model = req.excludeModels.includes("a/one") ? "b/two:high" : "a/one";
      process.stdout.write(JSON.stringify({ action: "proceed", model, env: { PI_ROUTER_SRC: "cmd", CUSTOM_CMD_TAG: "ok", DSA_ROUTER_BAD: "nope", PATH: "/blocked" } }));
    });
  `;
  const f = await fixture(t, {
    router: { command: [process.execPath, "-e", script], allowEnv: ["CUSTOM_CMD_*"] },
  });
  const w = await f.workflow();
  const r = await f.executor.run(w.ticket("cmd-test", { excludeModels: ["a/one"] }));
  assert.equal(r.status, "ok");
  assert.equal(f.spawns[0]!.env.DSA_MODEL, "b/two");
  assert.equal(f.spawns[0]!.env.PI_ROUTER_SRC, "cmd");
  assert.equal(f.spawns[0]!.env.CUSTOM_CMD_TAG, "ok");
  assert.equal(f.spawns[0]!.env.DSA_ROUTER_BAD, undefined, "DSA_ROUTER_* rejected from command router");
  assert.notEqual(f.spawns[0]!.env.PATH, "/blocked");

  // Bare model ID without provider/ is rejected so routers cannot bypass provider slots or provider-level excludeModels.
  const bare = await queryRouter({ command: [process.execPath, "-e", "process.stdout.write(JSON.stringify({ action: 'proceed', model: 'bare-model' }))"], onError: "fail" }, {
    v: 1, callId: "c", sessionId: "s", role: "worker", pinned: false, contextTokens: 0, excludeModels: [], reason: "start", metadata: {},
  });
  assert.equal(bare.action, "refuse");
  assert.match(bare.reason, /qualified "provider\/id\[:thinking\]"/);

  // Non-zero exit respects onError: "fail"
  const bad = await queryRouter({ command: [process.execPath, "-e", "process.stderr.write('oops'); process.exit(2)"], onError: "fail" }, {
    v: 1, callId: "c", sessionId: "s", role: "worker", pinned: false, contextTokens: 0, excludeModels: [], reason: "start", metadata: {},
  });
  assert.equal(bad.action, "refuse");
  assert.match(bad.reason, /router command failed: oops/);
});

// ---------------------------------------------------------------------------
// 6. outcomeUrl fire-and-forget reporting (ok, exhausted text, unreachable never blocks)
// ---------------------------------------------------------------------------

test("outcomeUrl receives ok and exhausted outcomes fire-and-forget without blocking execution", async t => {
  const outcomes: Record<string, unknown>[] = [];
  let attempt = 0;
  const srv = await startHttpServer(t, (req, body, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/outcome") {
      outcomes.push(JSON.parse(body) as Record<string, unknown>);
      res.end("{}");
      return;
    }
    attempt++;
    res.end(JSON.stringify({ action: "proceed", model: attempt === 1 ? "qa/m" : "qb/m" }));
  });

  const f = await fixture(t, {
    router: { url: `${srv.url}/v1/route`, outcomeUrl: `${srv.url}/v1/outcome` },
  }, {
    async onSpawn(spec) {
      if (spec.env.DSA_MODEL === "qa/m") return { exhaustedText: "quota exhausted for qa" };
      return { text: "recovered on qb" };
    },
  });
  const w = await f.workflow();
  const res = await f.executor.run(w.ticket("out-test"));
  assert.equal(res.status, "ok");
  assert.equal(res.output, "recovered on qb");
  await until(() => outcomes.length >= 2);
  assert.ok(outcomes.some(o => o.outcome === "exhausted" && o.provider === "qa"));
  assert.ok(outcomes.some(o => o.outcome === "ok" && o.provider === "qb"));

  // Unreachable outcomeUrl never throws or blocks
  assert.doesNotThrow(() => {
    reportRouterOutcome({ url: `${srv.url}/v1/route`, outcomeUrl: "http://127.0.0.1:1/unreachable" }, { v: 1, callId: "c", outcome: "ok" });
  });
});

test("queueWait shows router wait and maxRunning only when applicable", () => {
  const now = 1_800_000_000_000;
  const queuedBase = { key: "a", gen: 1, callId: "w@1/a@1", agent: "worker", phase: "queued" as const, exec: "w@1/a@1#1.1", model: "p/m" };
  const stateWithMax = foldLedger(emptyLedger(), [
    { seq: 1, ts: now - 1000, type: "config", hash: "h", config: { maxRunning: 2 } },
    { seq: 2, ts: now - 1000, type: "hold", pool: "memory", slot: 0, exec: "x#1.1" },
    { seq: 3, ts: now - 1000, type: "hold", pool: "memory", slot: 1, exec: "y#1.1" },
  ]);
  assert.deepEqual(queueWait(queuedBase, stateWithMax, now), { reason: "slot", detail: "maxRunning (2/2)" });
  assert.equal(queueWait({ ...queuedBase, command: "echo hi" }, stateWithMax, now), undefined, "command calls are not capped by maxRunning");
  assert.deepEqual(queueWait({ ...queuedBase, routerWait: { since: now - 500, reason: "rate limit" } }, emptyLedger(), now), {
    reason: "slot", detail: "waiting on router (rate limit)", since: now - 500,
  });
});

test("HTTP router: parentPinned resume sets pinned=true and reason=resume; shorthand { waitMs } retries; failover sends reason=failover", async t => {
  const seen: RouterRequest[] = [];
  let waitOnce = true;
  const srv = await startHttpServer(t, (_req, body, res) => {
    const req = JSON.parse(body) as RouterRequest;
    seen.push(req);
    res.setHeader("content-type", "application/json");
    if (req.callId.includes("/shorthand@") && waitOnce) {
      waitOnce = false;
      res.end(JSON.stringify({ waitMs: 250 }));
      return;
    }
    if (req.callId.includes("/parent-pin@")) {
      // Mutate pinned model to verify client-side refusal for parentPinned(t)
      res.end(JSON.stringify({ action: "proceed", model: "other/wrong" }));
      return;
    }
    if (req.callId.includes("/failover@")) {
      res.end(JSON.stringify({ action: "proceed", model: req.reason === "failover" ? "qb/ok" : "qa/bad" }));
      return;
    }
    res.end(JSON.stringify({ action: "proceed", model: "p/ok" }));
  });

  const f = await fixture(t, { router: { url: `${srv.url}/v1/route` } }, {
    async onSpawn(spec) {
      if (spec.env.DSA_MODEL === "qa/bad") return { exhaustedText: "quota exhausted" };
      return { text: "ok" };
    },
  });
  const w = await f.workflow();

  // 1. Shorthand { waitMs }
  const rShort = await f.executor.run(w.ticket("shorthand"));
  assert.equal(rShort.status, "ok");

  // 2. parentPinned(t) on resume (prior exec + delivered manual model forward) -> pinned=true, reason="resume", mutation refused
  const pinTicket = w.ticket("parent-pin");
  await w.journal.append(JT.exec, { call: pinTicket.callId, exec: `${pinTicket.callId}#1.1` });
  await w.journal.append(JT.fenced, { exec: `${pinTicket.callId}#1.1` });
  await w.journal.append("forward", { rid: "pin1", rid2: "pin1", dest: pinTicket.callId, hash: "h", envelope: { to: pinTicket.callId, kind: "model", body: { provider: "openai", model: "gpt-5.4" } } });
  await w.journal.append("forward-delivered", { rid: "pin1", rid2: "pin1", call: pinTicket.callId });
  await mkdir(callDir(f.home, w.wid, "parent-pin", 1), { recursive: true });
  await writeFile(callSession(f.home, w.wid, "parent-pin", 1), jsonLines([
    { type: "custom", customType: CT.exec, data: { exec: `${pinTicket.callId}#1.1` } },
    { type: "model_change", provider: "openai", modelId: "gpt-5.4" },
  ]));
  const rPin = await f.executor.run(pinTicket);
  assert.equal(rPin.status, "failed");
  assert.match(rPin.error ?? "", /model-unavailable: router mutated pinned model/);
  const pinReq = seen.find(r => r.callId === pinTicket.callId)!;
  assert.equal(pinReq.pinned, true);
  assert.equal(pinReq.reason, "resume");
  assert.equal(pinReq.currentModel, "openai/gpt-5.4");

  // 3. Failover after exhaustedText sends reason="failover" on retry
  const rFailover = await f.executor.run(w.ticket("failover"));
  assert.equal(rFailover.status, "ok");
  const foReqs = seen.filter(r => r.callId.includes("/failover@"));
  assert.deepEqual(foReqs.map(r => r.reason), ["start", "failover"]);
});

test("maxRunning also caps concurrent executions in local mode (without router)", async t => {
  const gates = new Map<string, () => void>();
  const f = await fixture(t, { maxRunning: 1, pools: { pool: ["p/m"] }, providers: { p: { slots: 5 } } }, {
    async onSpawn(spec) {
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      gates.set(spec.env.DSA_CALL!, release);
      return { gate, text: "ok" };
    },
  });
  const w = await f.workflow();
  const r1 = f.executor.run(w.ticket("a"));
  const r2 = f.executor.run(w.ticket("b"));
  await until(() => gates.size === 1);
  await delay(50);
  assert.equal(gates.size, 1);
  assert.equal(f.maxInFlight, 1);
  gates.get([...gates.keys()][0]!)!();
  await until(() => gates.size === 2);
  for (const rel of gates.values()) rel();
  const [res1, res2] = await Promise.all([r1, r2]);
  assert.equal(res1.status, "ok");
  assert.equal(res2.status, "ok");
  assert.equal(f.maxInFlight, 1);
});

// ---------------------------------------------------------------------------
// 7. Review regression tests (P0-1 .. P2-2)
// ---------------------------------------------------------------------------

test("P0-1: stale in-flight router refuse/proceed is discarded when router config is hot-reloaded or removed", async t => {
  let reqArrived!: () => void;
  const arrived = new Promise<void>(r => { reqArrived = r; });
  let releaseOld!: () => void;
  const oldGate = new Promise<void>(r => { releaseOld = r; });
  let oldMode: "refuse" | "proceed" = "refuse";

  const oldSrv = await startHttpServer(t, async (_req, _body, res) => {
    reqArrived();
    await oldGate;
    res.setHeader("content-type", "application/json");
    if (oldMode === "refuse") {
      res.statusCode = 409;
      res.end(JSON.stringify({ error: "stale router refusal" }));
    } else {
      res.end(JSON.stringify({ action: "proceed", model: "stale/wrong" }));
    }
  });

  // Case 1: old router returns 409 refuse after router is removed by hot reload -> must NOT seal failed; runs on local pool.
  const f = await fixture(t, {
    pools: { pool: ["localp/localm"] },
    router: { url: `${oldSrv.url}/v1/route` },
  });
  const w = await f.workflow();
  const run = f.executor.run(w.ticket("reload-remove", { model: "pool" }));
  await arrived;
  const localOnly: OrchestratorConfig = { writerLock: "off", k: { trackerMs: 15 }, pools: { pool: ["localp/localm"] } };
  await f.executor.reconfigure!(async () => {
    await f.orch.append("config", { hash: configHash(localOnly), config: orchestratorSettings(localOnly) });
  });
  releaseOld();
  const res = await run;
  assert.equal(res.status, "ok", "stale refuse from removed router must never seal the call");
  assert.equal(f.spawns[0]!.env.DSA_MODEL, "localp/localm");

  // Case 2: old router resolves proceed with stale/wrong right as router URL hot-reloads to newSrv -> discarded, uses newSrv.
  oldMode = "proceed";
  let req2Arrived!: () => void;
  const arrived2 = new Promise<void>(r => { req2Arrived = r; });
  let releaseOld2!: () => void;
  const oldGate2 = new Promise<void>(r => { releaseOld2 = r; });
  const oldSrv2 = await startHttpServer(t, async (_req, _body, res) => {
    req2Arrived();
    await oldGate2;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ action: "proceed", model: "stale/wrong" }));
  });
  const newSrv = await startHttpServer(t, (_req, _body, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ action: "proceed", model: "fresh/right" }));
  });
  const f2 = await fixture(t, { router: { url: `${oldSrv2.url}/v1/route` } });
  const w2 = await f2.workflow();
  const run2 = f2.executor.run(w2.ticket("reload-swap"));
  await arrived2;
  const swapped: OrchestratorConfig = { writerLock: "off", k: { trackerMs: 15 }, router: { url: `${newSrv.url}/v1/route` } };
  await f2.executor.reconfigure!(async () => {
    await f2.orch.append("config", { hash: configHash(swapped), config: orchestratorSettings(swapped) });
  });
  releaseOld2();
  const res2 = await run2;
  assert.equal(res2.status, "ok");
  assert.equal(f2.spawns[0]!.env.DSA_MODEL, "fresh/right");
});

test("P0-1: stale in-flight router response is discarded when newer send kind:model arrives mid-query", async t => {
  let firstArrived!: () => void;
  const arrived = new Promise<void>(r => { firstArrived = r; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(r => { releaseFirst = r; });
  const seen: RouterRequest[] = [];

  const srv = await startHttpServer(t, async (_req, body, res) => {
    const req = JSON.parse(body) as RouterRequest;
    seen.push(req);
    res.setHeader("content-type", "application/json");
    if (seen.length === 1) {
      firstArrived();
      await firstGate;
      // Stale refusal for the unpinned query must be discarded!
      res.statusCode = 409;
      res.end(JSON.stringify({ error: "stale refusal before model pin" }));
      return;
    }
    res.end(JSON.stringify({ action: "proceed", model: req.currentModel ?? "fallback/m" }));
  });

  const f = await fixture(t, { router: { url: `${srv.url}/v1/route` } });
  const w = await f.workflow();
  const tk = w.ticket("pin-race");
  const run = f.executor.run(tk);
  await arrived;

  // Deliver a newer send kind:model while the first router query is still in-flight.
  const fwd = await f.executor.forward(
    { rid: "m-pin-1", from: "main:test", to: "orch", sseq: 1, kind: "send", body: { to: tk.callId, kind: "model", model: "openai/new-pin:high" } },
    { journal: w.journal, widRev: tk.widRev, key: tk.key, gen: tk.gen },
  );
  assert.equal(fwd.action, "apply");
  releaseFirst();

  const res = await run;
  assert.equal(res.status, "ok");
  assert.equal(f.spawns[0]!.env.DSA_MODEL, "openai/new-pin");
  assert.ok(seen.length >= 2);
  assert.equal(seen[0]!.pinned, false);
  assert.equal(seen[1]!.pinned, true);
  assert.equal(seen[1]!.currentModel, "openai/new-pin:high");
});

test("P0-2: explicit wait (decision/action/waitMs/429) never falls back via onError: local; decision and action work identically", async t => {
  const baseReq: RouterRequest = { v: 1, callId: "c", sessionId: "s", role: "worker", pinned: false, contextTokens: 0, excludeModels: [], reason: "start", metadata: {} };
  let mode = "";
  const srv = await startHttpServer(t, (_req, _body, res) => {
    res.setHeader("content-type", "application/json");
    if (mode === "decision-wait") { res.end(JSON.stringify({ decision: "wait", waitMs: 500, reason: "busy" })); return; }
    if (mode === "action-wait") { res.end(JSON.stringify({ action: "wait", retryAfterMs: 400, reason: "slow" })); return; }
    if (mode === "shorthand-wait") { res.end(JSON.stringify({ waitMs: 300 })); return; }
    if (mode === "http-429") { res.statusCode = 429; res.setHeader("retry-after", "0.5"); res.end(JSON.stringify({ reason: "rpm" })); return; }
    if (mode === "decision-proceed") { res.end(JSON.stringify({ decision: "proceed", model: "p/m:high" })); return; }
    if (mode === "decision-refuse") { res.end(JSON.stringify({ decision: "refuse", reason: "no route" })); return; }
    res.statusCode = 503; res.end("down");
  });
  const cfg: RouterConfig = { url: `${srv.url}/v1/route`, onError: "local" };

  for (const m of ["decision-wait", "action-wait", "shorthand-wait", "http-429"] as const) {
    mode = m;
    const d = await queryRouter(cfg, baseReq);
    assert.equal(d.action, "wait", `${m} must stay wait even with onError: "local"`);
  }
  mode = "decision-proceed";
  const dp = await queryRouter(cfg, baseReq);
  assert.equal(dp.action, "proceed");
  assert.equal(dp.model.id, "m");
  assert.equal(dp.model.thinking, "high");

  mode = "decision-refuse";
  const dr = await queryRouter(cfg, baseReq);
  assert.equal(dr.action, "refuse");
  assert.match(dr.reason, /no route/);

  mode = "http-503";
  const de = await queryRouter(cfg, baseReq);
  assert.equal(de.action, "local", "transport/5xx errors still honor onError: local");
});

test("P0-2: per-call routerRetryNotBefore is not bypassed by ordinary wake() from other calls finishing", async t => {
  const waitMs = process.platform === "win32" ? 2500 : 500;
  const callATimes: number[] = [];
  const srv = await startHttpServer(t, (_req, body, res) => {
    const req = JSON.parse(body) as RouterRequest;
    res.setHeader("content-type", "application/json");
    if (req.callId.includes("/a@")) {
      callATimes.push(Date.now());
      if (callATimes.length === 1) {
        res.end(JSON.stringify({ decision: "wait", waitMs, reason: "cool down" }));
        return;
      }
      res.end(JSON.stringify({ decision: "proceed", model: "p/a" }));
      return;
    }
    res.end(JSON.stringify({ decision: "proceed", model: "p/b" }));
  });

  const f = await fixture(t, { router: { url: `${srv.url}/v1/route`, onError: "local" } });
  const w = await f.workflow();
  const runA = f.executor.run(w.ticket("a"));
  await until(() => callATimes.length === 1);

  // Trigger multiple ordinary wakes while A is inside its routerRetryNotBefore window.
  const others = await Promise.all([0, 1, 2].map(i => f.executor.run(w.ticket(`b${i}`))));
  for (const rb of others) assert.equal(rb.status, "ok");
  assert.equal(callATimes.length, 1, "ordinary wake() from other calls finishing must not re-query router before routerRetryNotBefore");

  const resA = await runA;
  assert.equal(resA.status, "ok");
  assert.equal(callATimes.length, 2);
  const minBackoff = waitMs - 100;
  assert.ok(callATimes[1]! - callATimes[0]! >= minBackoff, `expected >= ${minBackoff}ms backoff, got ${callATimes[1]! - callATimes[0]!}ms`);
});

test("P0-3: pinned thinking guard, bare IDs containing '/', and effective model+thinking excludeModels", async t => {
  // 1. matchesPinnedModel unit checks
  assert.equal(matchesPinnedModel(parseModel("p/m:high"), parseModel("p/m:high")), true);
  assert.equal(matchesPinnedModel(parseModel("p/m:low"), parseModel("p/m:high")), false);
  assert.equal(matchesPinnedModel(parseModel("p/m"), parseModel("p/m:high")), false);
  assert.equal(matchesPinnedModel(parseModel("p/m:low"), parseModel("p/m")), true);
  assert.equal(matchesPinnedModel(parseModel("p/m"), parseModel("p/m")), true);

  // 2. Bare IDs containing `/` in modelExcluded
  const orgModel = parseModel("u/org/model:high");
  const nested = parseModel("gateway/vendor/model-fast:low");
  assert.equal(modelExcluded(orgModel, ["org/model"]), true);
  assert.equal(modelExcluded(orgModel, ["org/model:high"]), true);
  assert.equal(modelExcluded(orgModel, ["org/model:low"]), false);
  assert.equal(modelExcluded(orgModel, ["u/org/model"]), true);
  assert.equal(modelExcluded(orgModel, ["u/org/model:high"]), true);
  assert.equal(modelExcluded(orgModel, ["u/org/model:low"]), false);
  assert.equal(modelExcluded(orgModel, ["v/org/model"]), false);
  assert.equal(modelExcluded(nested, ["vendor/model-fast"]), true);
  assert.equal(modelExcluded(nested, ["vendor/model-fast:low"]), true);
  assert.equal(modelExcluded(nested, ["vendor/model-fast:high"]), false);
  assert.equal(modelExcluded(nested, ["gateway/vendor/model-fast"]), true);
  assert.equal(modelExcluded(nested, ["family:fast"]), true);
  // Also works when provider was not pre-split on the Model object
  assert.equal(modelExcluded({ id: "u/org/model", thinking: "high" }, ["org/model:high"]), true);

  // 3. Router pinned thinking guard rejects p/m:low when pinned is p/m:high
  const srv = await startHttpServer(t, (_req, body, res) => {
    const req = JSON.parse(body) as RouterRequest;
    res.setHeader("content-type", "application/json");
    if (req.callId.includes("/pin-low@")) { res.end(JSON.stringify({ action: "proceed", model: "p/m:low" })); return; }
    if (req.callId.includes("/pin-ok@")) { res.end(JSON.stringify({ action: "proceed", model: "p/m:high" })); return; }
    if (req.callId.includes("/agent-think-excl@")) { res.end(JSON.stringify({ action: "proceed", model: "p/m" })); return; }
    if (req.callId.includes("/resume-think-excl@")) { res.end(JSON.stringify({ action: "proceed", model: "p/m" })); return; }
    res.end(JSON.stringify({ action: "proceed", model: "p/m:low" }));
  });
  const fRouter = await fixture(t, { router: { url: `${srv.url}/v1/route` } });
  const wRouter = await fRouter.workflow();

  const rPinLow = await fRouter.executor.run(wRouter.ticket("pin-low", {}, { model: "p/m:high" }));
  assert.equal(rPinLow.status, "failed");
  assert.match(rPinLow.error ?? "", /router mutated pinned model \(p\/m:high -> p\/m:low\)/);

  const rPinOk = await fRouter.executor.run(wRouter.ticket("pin-ok", {}, { model: "p/m:high" }));
  assert.equal(rPinOk.status, "ok");

  // 4. Router proceed checks effective model+thinking (including agent.thinking when router omits :thinking)
  const highAgent = { ...baseAgent, thinking: "high" };
  const rAgentExcl = await fRouter.executor.run(wRouter.ticket("agent-think-excl", { excludeModels: ["p/m:high"] }, { agent: highAgent }));
  assert.equal(rAgentExcl.status, "failed");
  assert.match(rAgentExcl.error ?? "", /router selected excluded model p\/m:high/);

  // 5. Router proceed on session resume checks session thinking_level_change
  const resumeTicket = wRouter.ticket("resume-think-excl", { excludeModels: ["p/m:high"] });
  await mkdir(callDir(fRouter.home, wRouter.wid, "resume-think-excl", 1), { recursive: true });
  await writeFile(callSession(fRouter.home, wRouter.wid, "resume-think-excl", 1), jsonLines([
    { type: "model_change", provider: "p", modelId: "m" },
    { type: "thinking_level_change", thinkingLevel: "high" },
  ]));
  const rResumeExcl = await fRouter.executor.run(resumeTicket);
  assert.equal(rResumeExcl.status, "failed");
  assert.match(rResumeExcl.error ?? "", /router selected excluded model p\/m:high/);

  // 6. Local pool selection + session resume check effective model+thinking (agent.thinking + thinking_level_change)
  const fLocal = await fixture(t, { pools: { pool: ["p/m", "q/n:low"] } });
  const wLocal = await fLocal.workflow();
  const rLocalPool = await fLocal.executor.run(wLocal.ticket("local-think", { model: "pool", excludeModels: ["p/m:high"] }, { agent: highAgent }));
  assert.equal(rLocalPool.status, "ok");
  assert.equal(fLocal.spawns[0]!.env.DSA_MODEL, "q/n", "p/m inherits agent thinking=high so p/m:high exclusion skips it");

  const localResume = wLocal.ticket("local-resume", { model: "pool", excludeModels: ["p/m:high"] });
  await mkdir(callDir(fLocal.home, wLocal.wid, "local-resume", 1), { recursive: true });
  await writeFile(callSession(fLocal.home, wLocal.wid, "local-resume", 1), jsonLines([
    { type: "custom", customType: CT.exec, data: { exec: `${localResume.callId}#1.1` } },
    { type: "model_change", provider: "p", modelId: "m" },
    { type: "thinking_level_change", thinkingLevel: "high" },
  ]));
  const rLocalResume = await fLocal.executor.run(localResume);
  assert.equal(rLocalResume.status, "ok");
  assert.equal(fLocal.spawns[1]!.env.DSA_MODEL, "q/n", "session resume with thinking_level_change=high must not resume excluded p/m:high");
});

test("P0-4: HTTP response exceeding 1 MiB is cancelled incrementally and treated as router adapter error", async t => {
  const baseReq: RouterRequest = { v: 1, callId: "c", sessionId: "s", role: "worker", pinned: false, contextTokens: 0, excludeModels: [], reason: "start", metadata: {} };
  let chunksWritten = 0;
  const bigSrv = await startHttpServer(t, (req, _body, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/with-cl") {
      const payload = "x".repeat(MAX_ROUTER_RESPONSE_BYTES + 1024);
      res.setHeader("content-length", String(Buffer.byteLength(payload)));
      res.end(payload);
      return;
    }
    // Chunked streaming response without content-length exceeding 1 MiB
    const chunk = Buffer.alloc(128 * 1024, 0x61);
    const writeMore = () => {
      if (res.destroyed || res.writableEnded) return;
      chunksWritten++;
      res.write(chunk);
      if (chunksWritten < 16) setImmediate(writeMore);
      else res.end();
    };
    writeMore();
  });

  const r1 = await queryRouter({ url: `${bigSrv.url}/stream`, onError: "fail" }, baseReq);
  assert.equal(r1.action, "refuse");
  assert.match(r1.reason, /exceeded 1048576 bytes/);

  const r2 = await queryRouter({ url: `${bigSrv.url}/with-cl`, onError: "local" }, baseReq);
  assert.equal(r2.action, "local");
  assert.match(r2.reason ?? "", /exceeded 1048576 bytes/);
});

test("P1-1: per-exec holdsProviderSlot handles onError: local model switch and router pool switch accurately", async t => {
  // Case A: onError: "local" fallback holds provA slot -> send kind:model to provB/m reserves provB and releases provA when provB answers.
  const srv503 = await startHttpServer(t, (_req, _body, res) => { res.statusCode = 503; res.end("down"); });
  let childStarted!: () => void;
  const started = new Promise<void>(r => { childStarted = r; });
  let sendSwitchDone!: () => void;
  const switchedGate = new Promise<void>(r => { sendSwitchDone = r; });
  let releaseChild!: () => void;
  const childGate = new Promise<void>(r => { releaseChild = r; });

  const fA = await fixture(t, {
    pools: { pool: ["provA/m"] },
    providers: { provA: { slots: 1 }, provB: { slots: 1 } },
    router: { url: `${srv503.url}/v1/route`, onError: "local", holdProviderSlots: false },
  }, {
    async onSpawn() {
      return {
        async onStream(stdout) {
          childStarted();
          await switchedGate;
          // Emit assistant message from provB/m so executor observes the switch and releases provA!
          stdout.write(JSON.stringify({ type: "message_start", message: { role: "assistant", provider: "provB", model: "m" } }) + "\n");
          await childGate;
        },
        text: "done",
      };
    },
  });
  const wA = await fA.workflow();
  const tkA = wA.ticket("fallback-switch", { model: "pool" });
  const runA = fA.executor.run(tkA);
  await started;
  await until(() => wA.journal.entries().some(e => e.type === "tracked" && String(e.exec).startsWith(`${tkA.callId}#`)));

  // Verify provA slot is held initially.
  const heldBefore = [...foldLedger(emptyLedger(), fA.orch.entries()).held.values()].map(h => h.pool);
  assert.ok(heldBefore.includes("provA"), "fallback launch must hold provA slot");

  const fwdA = await fA.executor.forward(
    { rid: "sw-a-to-b", from: "main:test", to: "orch", sseq: 1, kind: "send", body: { to: tkA.callId, kind: "model", model: "provB/m" } },
    { journal: wA.journal, widRev: tkA.widRev, key: tkA.key, gen: tkA.gen },
  );
  assert.equal(fwdA.action, "apply");

  // provB must be reserved while provA is still held until provB answers.
  const heldReserved = [...foldLedger(emptyLedger(), fA.orch.entries()).held.values()].map(h => h.pool);
  assert.ok(heldReserved.includes("provA"));
  assert.ok(heldReserved.includes("provB"), "onError: local execution must reserve provB slot on send kind:model");

  sendSwitchDone();
  await until(() => {
    const pools = [...foldLedger(emptyLedger(), fA.orch.entries()).held.values()].map(h => h.pool);
    return pools.includes("provB") && !pools.includes("provA");
  });
  releaseChild();
  const resA = await runA;
  assert.equal(resA.status, "ok");

  // Case B: router-managed execution (holdsProviderSlot: false) switching by pool name is NOT blocked by 0 local provider slots!
  const srvOk = await startHttpServer(t, (_req, _body, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ action: "proceed", model: "provA/m" }));
  });
  let startedB!: () => void;
  const bUp = new Promise<void>(r => { startedB = r; });
  let releaseB!: () => void;
  const bGate = new Promise<void>(r => { releaseB = r; });

  const fB = await fixture(t, {
    pools: { switchPool: ["provB/m"] },
    providers: { provA: { slots: 0 }, provB: { slots: 0 } },
    router: { url: `${srvOk.url}/v1/route`, holdProviderSlots: false },
  }, {
    async onSpawn() {
      startedB();
      return { gate: bGate, text: "ok" };
    },
  });
  const wB = await fB.workflow();
  const tkB = wB.ticket("router-pool-switch");
  const runB = fB.executor.run(tkB);
  await bUp;
  await until(() => wB.journal.entries().some(e => e.type === "tracked" && String(e.exec).startsWith(`${tkB.callId}#`)));

  const fwdB = await fB.executor.forward(
    { rid: "sw-pool", from: "main:test", to: "orch", sseq: 1, kind: "send", body: { to: tkB.callId, kind: "model", model: "switchPool" } },
    { journal: wB.journal, widRev: tkB.widRev, key: tkB.key, gen: tkB.gen },
  );
  assert.equal(fwdB.action, "apply", "router-managed execution must not be blocked by local 0-slot provider limits on pool switch");
  releaseB();
  const resB = await runB;
  assert.equal(resB.status, "ok");
});

test("P1-2: holdProviderSlots: true applies yields() priority so a waiting resuming call is not starved by a faster new call", async t => {
  const srv = await startHttpServer(t, async (_req, body, res) => {
    const req = JSON.parse(body) as RouterRequest;
    // Intentionally make the resuming call's router response slower than the fresh call's!
    if (req.callId.includes("/resumer@")) await delay(60);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ action: "proceed", model: "p/m" }));
  });
  const launchOrder: string[] = [];
  let releaseHolder!: () => void;
  const holderGate = new Promise<void>(r => { releaseHolder = r; });
  let holderRunning!: () => void;
  const holderUp = new Promise<void>(r => { holderRunning = r; });

  const f = await fixture(t, {
    providers: { p: { slots: 1 } },
    router: { url: `${srv.url}/v1/route`, holdProviderSlots: true },
    k: { trackerMs: 40 },
  }, {
    async onSpawn(spec) {
      launchOrder.push(spec.env.DSA_CALL!);
      if (spec.env.DSA_CALL!.includes("/holder@")) {
        holderRunning();
        return { gate: holderGate, text: "held" };
      }
      return { delayMs: 25, text: "done" };
    },
  });
  const w = await f.workflow();
  const holderRun = f.executor.run(w.ticket("holder"));
  await holderUp;

  // Prepare resumer with a prior fenced exec so resume === true.
  const resumerTicket = w.ticket("resumer");
  await w.journal.append(JT.exec, { call: resumerTicket.callId, exec: `${resumerTicket.callId}#1.1` });
  await w.journal.append(JT.fenced, { exec: `${resumerTicket.callId}#1.1` });

  // Wait until resumer has attempted and been blocked on provider p before releasing holder.
  const resumerRun = f.executor.run(resumerTicket);
  const freshRun = f.executor.run(w.ticket("fresh"));
  await delay(140); // allow both to hit providerFull at least once

  releaseHolder();
  const results = await Promise.all([holderRun, resumerRun, freshRun]);
  assert.ok(results.every(r => r.status === "ok"));
  assert.equal(launchOrder.length, 3);
  assert.ok(launchOrder[0]!.includes("/holder@"));
  assert.ok(launchOrder[1]!.includes("/resumer@"), `expected resumer before fresh, got order: ${launchOrder.join(" -> ")}`);
  assert.ok(launchOrder[2]!.includes("/fresh@"));
});

test("P1-3: command router terminates process tree on timeout and enforces 1 MiB cap in raw UTF-8 Buffer bytes", async t => {
  const baseReq: RouterRequest = { v: 1, callId: "c", sessionId: "s", role: "worker", pinned: false, contextTokens: 0, excludeModels: [], reason: "start", metadata: {} };

  // 1. Multi-byte UTF-8 overflow: 400,000 '中' chars = 400k JS string length (< 1 MiB) but 1,200,000 bytes (> 1 MiB)!
  const utf8Script = `process.stdout.write(JSON.stringify({ action: "proceed", model: "p/m", reason: "中".repeat(400000) }));`;
  const rBytes = await queryRouter({ command: [process.execPath, "-e", utf8Script], onError: "fail", timeoutMs: 5000 }, baseReq);
  assert.equal(rBytes.action, "refuse");
  assert.match(rBytes.reason, /stdout exceeded 1 MiB/);

  // 2. Grandchild process holding stdout open is terminated cleanly on timeout without hanging
  const pidFile = join(await mkdtemp(join(tmpdir(), "dsa-cmd-tree-")), "grandchild.pid");
  t.after(() => rm(join(pidFile, ".."), { recursive: true, force: true }));
  const treeScript = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", 1, "ignore"] });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
    setTimeout(() => {}, 30000);
  `;
  const t0 = Date.now();
  const rTimeout = await queryRouter({ command: [process.execPath, "-e", treeScript], onError: "fail", timeoutMs: 250 }, baseReq);
  const elapsed = Date.now() - t0;
  assert.equal(rTimeout.action, "refuse");
  assert.match(rTimeout.reason, /timed out/);
  assert.ok(elapsed < 3000, `command timeout must settle promptly even with grandchild holding stdout, took ${elapsed}ms`);

  if (process.platform !== "win32") {
    const pidText = await import("node:fs/promises").then(fs => fs.readFile(pidFile, "utf8").catch(() => ""));
    const gcPid = Number(pidText.trim());
    if (gcPid > 0) {
      await delay(50);
      let alive = true;
      try { process.kill(gcPid, 0); } catch { alive = false; }
      assert.equal(alive, false, `grandchild PID ${gcPid} must be terminated on timeout`);
    }
  }
});

test("P1-4: outcomeUrl sends only structured fields (never raw error/assistant text) and respects outcomeTokenEnv", async t => {
  const outcomes: { body: Record<string, unknown>; auth?: string }[] = [];
  const routeAuths: (string | undefined)[] = [];
  process.env.TEST_ROUTE_TOK = "route-secret";
  process.env.TEST_OUTCOME_TOK = "outcome-secret";
  t.after(() => {
    delete process.env.TEST_ROUTE_TOK;
    delete process.env.TEST_OUTCOME_TOK;
  });

  let attempt = 0;
  const srv = await startHttpServer(t, (req, body, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/outcome") {
      outcomes.push({ body: JSON.parse(body) as Record<string, unknown>, auth: req.headers.authorization });
      res.end("{}");
      return;
    }
    routeAuths.push(req.headers.authorization);
    attempt++;
    res.end(JSON.stringify({ action: "proceed", model: attempt === 1 ? "qa/m" : "qb/m" }));
  });

  const f = await fixture(t, {
    router: {
      url: `${srv.url}/v1/route`,
      outcomeUrl: `${srv.url}/v1/outcome`,
      tokenEnv: "TEST_ROUTE_TOK",
      outcomeTokenEnv: "TEST_OUTCOME_TOK",
    },
  }, {
    async onSpawn(spec) {
      if (spec.env.DSA_MODEL === "qa/m") return { exhaustedText: "SENSITIVE_PROMPT_TEXT quota exhausted for qa" };
      return { text: "SENSITIVE_ASSISTANT_OUTPUT" };
    },
  });
  const w = await f.workflow();
  const res = await f.executor.run(w.ticket("out-safe"));
  assert.equal(res.status, "ok");
  await until(() => outcomes.length >= 2);

  assert.equal(routeAuths[0], "Bearer route-secret");
  for (const o of outcomes) {
    assert.equal(o.auth, "Bearer outcome-secret", "outcomeUrl must use outcomeTokenEnv when configured");
    assert.equal("error" in o.body, false, "outcomeUrl must never include raw error field");
    const serialized = JSON.stringify(o.body);
    assert.equal(serialized.includes("SENSITIVE_"), false, "outcomeUrl must never leak raw error or assistant text");
  }
  assert.ok(outcomes.some(o => o.body.outcome === "exhausted" && o.body.reasonCode === "quota_exhausted" && o.body.provider === "qa"));
  assert.ok(outcomes.some(o => o.body.outcome === "ok" && o.body.reasonCode === "ok" && o.body.provider === "qb"));

  // Fallback to tokenEnv when outcomeTokenEnv is omitted
  const before = outcomes.length;
  reportRouterOutcome({ url: `${srv.url}/v1/route`, outcomeUrl: `${srv.url}/v1/outcome`, tokenEnv: "TEST_ROUTE_TOK" }, {
    v: 1, callId: "c1", outcome: "rate_limited", reasonCode: "rate_limited",
  });
  await until(() => outcomes.length > before);
  assert.equal(outcomes.at(-1)!.auth, "Bearer route-secret");
  assert.equal(outcomes.at(-1)!.body.reasonCode, "rate_limited");
});

test("P1-5: local excludeModels does not prematurely reject a valid explicit model override when default pool filters to empty", async t => {
  const f = await fixture(t, { pools: { pool: ["anthropic/claude-opus-4-5"] } });
  const w = await f.workflow();

  // 1. Follow-up explicit model override (`ticket.model`) succeeds even though agent's default pool is 100% excluded.
  const r1 = await f.executor.run(w.ticket("override-ticket-model", { excludeModels: ["anthropic"] }, { model: "openai/gpt-5.4" }));
  assert.equal(r1.status, "ok");
  assert.equal(f.spawns[0]!.env.DSA_MODEL, "openai/gpt-5.4");

  // 2. Pending send kind:model forward succeeds even though agent's default pool is 100% excluded.
  const tk2 = w.ticket("override-forward-model", { excludeModels: ["anthropic"] });
  await w.journal.append("forward", {
    rid: "m-ovr", rid2: "m-ovr", dest: tk2.callId, hash: "h",
    envelope: { to: tk2.callId, kind: "model", body: { provider: "openai", model: "gpt-5.4" } },
  });
  const r2 = await f.executor.run(tk2);
  assert.equal(r2.status, "ok");
  assert.equal(f.spawns[1]!.env.DSA_MODEL, "openai/gpt-5.4");

  // 3. Explicit spec.model overrides agent's default pool cleanly.
  const r3 = await f.executor.run(w.ticket("override-spec-model", { model: "openai/gpt-5.4", excludeModels: ["anthropic"] }));
  assert.equal(r3.status, "ok");
  assert.equal(f.spawns[2]!.env.DSA_MODEL, "openai/gpt-5.4");
});

test("P2-2: queueWait and whyWaiting/waitsOf agree on wait-reason precedence for routerWait and localSlotAccounting", () => {
  const now = 1_800_000_000_000;
  const wid = "W1", callId = `${wid}@1/a@1`, exec = `${callId}#1.1`;
  const callSnap = {
    key: "a", gen: 1, callId, agent: "worker", phase: "queued" as const, exec, model: "p/m",
    routerWait: { since: now - 500, reason: "router busy" },
  };

  // Case 1: holdProviderSlots: true + provider p exhausted + active routerWait -> BOTH report router wait (slot), NOT provider-exhausted!
  const ledgerHoldSlots = foldLedger(emptyLedger(), [
    { seq: 1, ts: now - 5000, type: "config", hash: "h1", config: { providers: { p: { slots: 1 } }, router: { url: "http://127.0.0.1:7890", holdProviderSlots: true } } },
    { seq: 2, ts: now - 2000, type: "provider-exhausted", provider: "p", exec: "other#1.1", since: now - 2000, nextTry: now + 60_000, error: "quota" },
  ]);
  const jEntries = [
    { seq: 1, ts: now - 1000, type: "wf-created", revision: 1 },
    { seq: 2, ts: now - 900, type: "call", key: "a", gen: 1, spec: { agent: "worker", model: "p/m" } },
    { seq: 3, ts: now - 800, type: "exec", call: callId, exec },
    { seq: 4, ts: now - 500, type: "slot-wait", call: callId, exec, router: true, since: now - 500, reason: "router busy" },
  ];
  const q1 = queueWait(callSnap, ledgerHoldSlots, now);
  const w1 = waitsOf(foldWaits(wid, jEntries), { now, ledger: ledgerHoldSlots }).get(callId);
  assert.equal(q1?.reason, "slot");
  assert.equal(q1?.detail, "waiting on router (router busy)");
  assert.equal(w1?.reason, "slot");
  assert.equal(w1?.detail, "waiting on router (router busy)");

  // Also test direct whyWaiting with routerWait + exhausted coinciding.
  const direct = whyWaiting({
    exec: { id: exec, since: now - 800, selected: false },
    providers: ["p"],
    exhausted: ledgerHoldSlots.exhausted,
    routerWait: { since: now - 500, reason: "router busy" },
  }, now);
  assert.equal(direct?.reason, "slot");
  assert.equal(direct?.detail, "waiting on router (router busy)");

  // Case 2: router with holdProviderSlots: false (local slot accounting does NOT apply) -> local exhaustion & full local provider slots are ignored by BOTH!
  const ledgerRouterOwns = foldLedger(emptyLedger(), [
    { seq: 1, ts: now - 5000, type: "config", hash: "h2", config: { providers: { p: { slots: 1 } }, router: { url: "http://127.0.0.1:7890", holdProviderSlots: false } } },
    { seq: 2, ts: now - 2000, type: "provider-exhausted", provider: "p", exec: "other#1.1", since: now - 2000, nextTry: now + 60_000, error: "quota" },
    { seq: 3, ts: now - 1500, type: "hold", pool: "p", slot: 0, exec: "other#1.1" },
  ]);
  const jNoRouterWait = jEntries.slice(0, 3);
  const callSnapNoRouterWait = { key: "a", gen: 1, callId, agent: "worker", phase: "queued" as const, exec, model: "p/m" };
  assert.equal(queueWait(callSnapNoRouterWait, ledgerRouterOwns, now), undefined, "queueWait ignores local exhaustion/slots when router owns provider slots");
  assert.equal(waitsOf(foldWaits(wid, jNoRouterWait), { now, ledger: ledgerRouterOwns }).get(callId), undefined, "waitsOf ignores local exhaustion/slots within grace window when router owns provider slots");
});

test("R2-P0/P1: 429/409 huge bodies keep status semantics; local explicit switch inherits session thinking; defaultModel reload invalidates in-flight route; cyclic pool propagates; empty outcomeTokenEnv strips route auth", async t => {
  const baseReq: RouterRequest = { v: 1, callId: "c", sessionId: "s", role: "worker", pinned: false, contextTokens: 0, excludeModels: [], reason: "start", metadata: {} };

  // 1. P0-1: HTTP 429 and 409 with Content-Length > 1 MiB must NEVER fall back to onError:"local".
  let bigStatus = 429;
  const bigStatusSrv = await startHttpServer(t, (_req, _body, res) => {
    const payload = "x".repeat(MAX_ROUTER_RESPONSE_BYTES + 2048);
    res.statusCode = bigStatus;
    if (bigStatus === 429) res.setHeader("retry-after", "2");
    res.setHeader("content-length", String(Buffer.byteLength(payload)));
    res.end(payload);
  });
  const cfgLocalErr: RouterConfig = { url: `${bigStatusSrv.url}/v1/route`, onError: "local" };
  const d429 = await queryRouter(cfgLocalErr, baseReq);
  assert.equal(d429.action, "wait");
  assert.equal(d429.retryAfterMs, 2000);
  bigStatus = 409;
  const d409 = await queryRouter(cfgLocalErr, baseReq);
  assert.equal(d409.action, "refuse");

  // 2. P0-2: Local explicit model switch (`ticket.model`) without :thinking must check inherited session thinking_level_change against excludeModels.
  const fExcl = await fixture(t, { pools: { pool: ["p/m"] } });
  const wExcl = await fExcl.workflow();
  const tkSwitch = wExcl.ticket("local-explicit-session-think", { excludeModels: ["q/n:high"] }, { model: "q/n" });
  await mkdir(callDir(fExcl.home, wExcl.wid, "local-explicit-session-think", 1), { recursive: true });
  await writeFile(callSession(fExcl.home, wExcl.wid, "local-explicit-session-think", 1), jsonLines([
    { type: "model_change", provider: "p", modelId: "m" },
    { type: "thinking_level_change", thinkingLevel: "high" },
  ]));
  const rSwitch = await fExcl.executor.run(tkSwitch);
  assert.equal(rSwitch.status, "failed");
  assert.match(rSwitch.error ?? "", /excludeModels/);

  // 3. P1-3: Hot-reloading defaultModel while a router query is in-flight invalidates the stale response.
  let firstIn!: () => void;
  const firstInP = new Promise<void>(r => { firstIn = r; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(r => { releaseFirst = r; });
  const targetsSeen: (string | undefined)[] = [];
  const reloadSrv = await startHttpServer(t, async (_req, body, res) => {
    const req = JSON.parse(body) as RouterRequest;
    targetsSeen.push(req.target);
    res.setHeader("content-type", "application/json");
    if (targetsSeen.length === 1) {
      firstIn();
      await firstGate;
    }
    res.end(JSON.stringify({ action: "proceed", model: req.target ?? "p/fallback" }));
  });
  const fReload = await fixture(t, { defaultModel: "p/old", router: { url: `${reloadSrv.url}/v1/route` } });
  const wReload = await fReload.workflow();
  const noModelAgent = { ...baseAgent, model: undefined };
  const runReload = fReload.executor.run(wReload.ticket("default-model-reload", {}, { agent: noModelAgent }));
  await firstInP;
  const reloadedCfg: OrchestratorConfig = { writerLock: "off", k: { trackerMs: 15 }, defaultModel: "p/new", router: { url: `${reloadSrv.url}/v1/route` } };
  await fReload.executor.reconfigure!(async () => {
    await fReload.orch.append("config", { hash: configHash(reloadedCfg), config: orchestratorSettings(reloadedCfg) });
  });
  releaseFirst();
  const rReload = await runReload;
  assert.equal(rReload.status, "ok");
  assert.equal(fReload.spawns[0]!.env.DSA_MODEL, "p/new");
  assert.deepEqual(targetsSeen, ["p/old", "p/new"]);

  // 4. P1-4: Cyclic default pool still propagates PoolUnresolved even when ticket.model is provided.
  const fCyclic = await fixture(t, { pools: { loop: ["loop"] } });
  const wCyclic = await fCyclic.workflow();
  const rCyclic = await fCyclic.executor.run(wCyclic.ticket("cyclic-pool", { model: "loop" }, { model: "q/n" }));
  assert.equal(rCyclic.status, "failed");
  assert.match(rCyclic.error ?? "", /loop|cycle|unresolved/i);

  // 5. P1-5: When outcomeTokenEnv is explicitly configured but unset, route headers.Authorization must NOT leak to outcomeUrl.
  let gotOutcomeAuth: string | undefined = "not-called";
  let outcomeDone!: () => void;
  const outcomeDoneP = new Promise<void>(r => { outcomeDone = r; });
  const outcomeSrv = await startHttpServer(t, (req, _body, res) => {
    gotOutcomeAuth = req.headers.authorization;
    res.end("{}");
    outcomeDone();
  });
  delete process.env.TEST_MISSING_OUTCOME_TOKEN;
  reportRouterOutcome({
    url: `${outcomeSrv.url}/v1/route`,
    headers: { Authorization: "Bearer route-only-secret" },
    outcomeUrl: `${outcomeSrv.url}/v1/outcome`,
    outcomeTokenEnv: "TEST_MISSING_OUTCOME_TOKEN",
  }, { v: 1, callId: "c1", outcome: "ok", reasonCode: "ok" });
  await outcomeDoneP;
  assert.equal(gotOutcomeAuth, undefined, "route Authorization must be stripped when outcomeTokenEnv is explicitly set but unset");
});
