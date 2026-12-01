import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { openJournal } from "../../../src/kernel/journal.ts";
import { ulid } from "../../../src/kernel/ids.ts";
import { callDir, callSession, journalPath, orchInbox, orchLedger } from "../../../src/paths.ts";
import { publishRequest } from "../../../src/kernel/mailbox.ts";
import { CT, JT, type Containment, type JournalHandle, type ProcInfo, type Request, type RunBody, type SpawnSpec } from "../../../src/types.ts";
import type { CallEffects, CallTicket, OrchestratorConfig } from "../../../src/orchestrator/contract.ts";
import { configHash, configProblem, orchestratorSettings } from "../../../src/orchestrator/config.ts";
import { Engine } from "../../../src/orchestrator/engine.ts";
import { emptyLedger, foldLedger } from "../../../src/orchestrator/ledger.ts";
import { statusBrief, workflowSnapshot } from "../../../src/orchestrator/snapshot.ts";
import { foldWaits, waitsOf } from "../../../src/events/waiting.ts";
import createExecutor, { isWriterCall, matchedFreezePath } from "../../../src/orchestrator/executor/index.ts";
import { fakeExecutor } from "./engine/fake.ts";

const jsonLines = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join("\n") + "\n";

const baseAgent = {
  name: "worker", description: "test", body: "test", model: "p/m",
  sourcePath: "/fixture/worker.md", source: "project" as const,
  systemPromptMode: "replace" as const, inheritProjectContext: false, inheritSkills: false,
};

async function until(predicate: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for predicate");
    await delay(10);
  }
}

async function fixture(t: TestContext, config: OrchestratorConfig, opts: {
  onSpawn?: (spec: SpawnSpec, sessionPath: string) => Promise<{
    delayMs?: number;
    text?: string;
    gate?: Promise<void>;
    usage?: { input?: number; output?: number; cost?: { total: number } };
  }>;
  onPrepare?: (t: CallTicket) => void;
  onBeforeSeal?: (t: CallTicket) => void;
} = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "dsa-guardrails-")));
  const orch = await openJournal(orchLedger(home));
  const journals: JournalHandle[] = [];
  const fullConfig: OrchestratorConfig = { writerLock: "off", k: { trackerMs: 15 }, ...config };
  await orch.append("config", { hash: configHash(fullConfig), config: orchestratorSettings(fullConfig) });
  t.mock.method(console, "error", () => {});

  const effects: CallEffects = {
    prepare: async ticket => { opts.onPrepare?.(ticket); return { cwd: ticket.cwd }; },
    beforeSeal: async (ticket, _exec, result) => { opts.onBeforeSeal?.(ticket); return result; },
    afterSeal: async () => {},
    recover: async () => {},
  };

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
          if (action.gate) await action.gate;
          const [provider, ...rest] = (spec.env.DSA_MODEL ?? "p/m").split("/");
          const modelId = rest.join("/") || "m";
          await mkdir(callDir(home, m[1]!, m[2]!, Number(m[3])), { recursive: true });
          await appendFile(sessionPath, jsonLines([
            { type: "custom", customType: CT.exec, data: { exec: spec.exec } },
            {
              type: "message",
              message: {
                id: `msg-${spawns.length}`,
                role: "assistant",
                provider,
                model: modelId,
                content: action.text ?? "done",
                stopReason: "stop",
                ...(action.usage ? { usage: action.usage } : {}),
              },
            },
          ]));
          stdout.end('{"type":"agent_settled"}\n');
          stderr.end();
          return { code: 0, signal: null };
        } finally {
          inFlight--;
        }
      })();
      return { pid: 2000 + spawns.length, start: `s-${spawns.length}`, stdin: new PassThrough(), stdout, stderr, exited };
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

  const workflow = async (origin?: string) => {
    const wid = ulid(), rid = ulid(), journal = await openJournal(journalPath(home, wid));
    journals.push(journal);
    await orch.append(JT.created, { rid, wid, ...(origin !== undefined ? { origin } : {}) });
    await journal.append("wf-created", { revision: 1, ...(origin !== undefined ? { origin } : {}) });
    const ticket = (key: string, specOverrides: Partial<CallTicket["spec"]> = {}, ticketOverrides: Partial<CallTicket> = {}): CallTicket => ({
      wid, widRev: `${wid}@1`, key, gen: 1, callId: `${wid}@1/${key}@1`,
      cwd: home, journal,
      spec: { agent: "worker", task: `task-${key}`, ...specOverrides },
      agent: baseAgent,
      ...ticketOverrides,
    });
    return { wid, journal, ticket };
  };

  return { home, orch, config: fullConfig, executor, workflow, spawns, get maxInFlight() { return maxInFlight; } };
}

// ---------------------------------------------------------------------------
// 1. Config validation
// ---------------------------------------------------------------------------

test("configProblem validates defaultUsageBudget, maxWipPerOrigin, and freezePaths", () => {
  // Backward compatibility: omitting all three is a no-op and preserves configHash.
  const base = { defaultModel: "p/m", providers: { p: { slots: 2 } } };
  assert.equal(configProblem(base), undefined);
  assert.deepEqual(orchestratorSettings(base), base);

  // defaultUsageBudget: valid
  assert.equal(configProblem({ defaultUsageBudget: { costUsd: 5 } }), undefined);
  assert.equal(configProblem({ defaultUsageBudget: { tokens: 100_000 } }), undefined);
  assert.equal(configProblem({ defaultUsageBudget: { costUsd: 0, tokens: 0 } }), undefined);
  assert.equal(configProblem({ defaultUsageBudget: { costUsd: 2.5, tokens: 50_000 } }), undefined);
  assert.notEqual(configHash({ defaultUsageBudget: { costUsd: 5 } }), configHash({}));

  // defaultUsageBudget: invalid
  assert.equal(configProblem({ defaultUsageBudget: 5 }), "defaultUsageBudget must be { costUsd?, tokens? }");
  assert.equal(configProblem({ defaultUsageBudget: [] }), "defaultUsageBudget must be { costUsd?, tokens? }");
  assert.equal(configProblem({ defaultUsageBudget: null }), "defaultUsageBudget must be { costUsd?, tokens? }");
  assert.equal(configProblem({ defaultUsageBudget: {} }), "defaultUsageBudget must set at least one of costUsd or tokens");
  assert.equal(configProblem({ defaultUsageBudget: { usd: 5 } }), "defaultUsageBudget.usd is not a budget key (costUsd, tokens)");
  assert.equal(configProblem({ defaultUsageBudget: { costUsd: -0.01 } }), "defaultUsageBudget.costUsd must be a nonnegative number");
  assert.equal(configProblem({ defaultUsageBudget: { costUsd: Infinity } }), "defaultUsageBudget.costUsd must be a nonnegative number");
  assert.equal(configProblem({ defaultUsageBudget: { costUsd: NaN } }), "defaultUsageBudget.costUsd must be a nonnegative number");
  assert.equal(configProblem({ defaultUsageBudget: { costUsd: "5" } }), "defaultUsageBudget.costUsd must be a nonnegative number");
  assert.equal(configProblem({ defaultUsageBudget: { tokens: -1 } }), "defaultUsageBudget.tokens must be a nonnegative number");
  assert.equal(configProblem({ defaultUsageBudget: { tokens: "100" } }), "defaultUsageBudget.tokens must be a nonnegative number");

  // maxWipPerOrigin: valid
  assert.equal(configProblem({ maxWipPerOrigin: 1 }), undefined);
  assert.equal(configProblem({ maxWipPerOrigin: 6 }), undefined);
  assert.notEqual(configHash({ maxWipPerOrigin: 3 }), configHash({}));

  // maxWipPerOrigin: invalid
  assert.equal(configProblem({ maxWipPerOrigin: 0 }), "maxWipPerOrigin must be a positive integer");
  assert.equal(configProblem({ maxWipPerOrigin: -2 }), "maxWipPerOrigin must be a positive integer");
  assert.equal(configProblem({ maxWipPerOrigin: 1.5 }), "maxWipPerOrigin must be a positive integer");
  assert.equal(configProblem({ maxWipPerOrigin: "4" }), "maxWipPerOrigin must be a positive integer");
  assert.equal(configProblem({ maxWipPerOrigin: Infinity }), "maxWipPerOrigin must be a positive integer");
  assert.equal(configProblem({ maxWipPerOrigin: NaN }), "maxWipPerOrigin must be a positive integer");

  // freezePaths: valid
  assert.equal(configProblem({ freezePaths: [] }), undefined);
  assert.equal(configProblem({ freezePaths: ["/srv/prod", "/opt/release/"] }), undefined);
  assert.notEqual(configHash({ freezePaths: ["/srv/prod"] }), configHash({}));

  // freezePaths: invalid
  assert.equal(configProblem({ freezePaths: "/srv/prod" }), "freezePaths must be an array of non-empty strings");
  assert.equal(configProblem({ freezePaths: {} }), "freezePaths must be an array of non-empty strings");
  assert.equal(configProblem({ freezePaths: [""] }), "freezePaths must be an array of non-empty strings");
  assert.equal(configProblem({ freezePaths: ["   "] }), "freezePaths must be an array of non-empty strings");
  assert.equal(configProblem({ freezePaths: ["/ok", 42] }), "freezePaths must be an array of non-empty strings");
});

// ---------------------------------------------------------------------------
// 2. defaultUsageBudget fallback & P31 budget enforcement
// ---------------------------------------------------------------------------

test("defaultUsageBudget unset is a no-op; configured default enforces P31 refusal on that workflow only", async t => {
  // Unset defaultUsageBudget: large spend never blocks subsequent calls.
  const fNoop = await fixture(t, {}, {
    onSpawn: async () => ({ text: "ok", usage: { input: 5000, output: 1000, cost: { total: 99 } } }),
  });
  const wNoop = await fNoop.workflow("main:noop");
  assert.equal((await fNoop.executor.run(wNoop.ticket("a"))).status, "ok");
  assert.equal((await fNoop.executor.run(wNoop.ticket("b"))).status, "ok");

  // Configured defaultUsageBudget: { costUsd: 1.0 }
  const f = await fixture(t, { defaultUsageBudget: { costUsd: 1.0 } }, {
    onSpawn: async () => ({ text: "spent", usage: { input: 100, output: 50, cost: { total: 1.25 } } }),
  });
  const wfA = await f.workflow("main:sess-a");
  const wfB = await f.workflow("main:sess-b");

  // First call in wfA runs and records $1.25 (exceeds default $1.00).
  const first = await f.executor.run(wfA.ticket("first"));
  assert.equal(first.status, "ok");
  assert.equal(first.usage?.costUsd, 1.25);

  // Second call in wfA is refused by existing P31 workflow budget enforcement without spawning a child.
  const spawnsBefore = f.spawns.length;
  const second = await f.executor.run(wfA.ticket("second"));
  assert.equal(second.status, "failed");
  assert.equal(second.error, "workflow budget reached");
  assert.equal(f.spawns.length, spawnsBefore, "refused call must not spawn a child");
  assert.equal(wfA.journal.entries().filter(e => e.type === JT.attention && (e.item as { kind: string }).kind === "budget").length, 1);

  // Separate workflow wfB is completely unaffected by wfA's budget breach.
  const other = await f.executor.run(wfB.ticket("other"));
  assert.equal(other.status, "ok");
  assert.equal(wfB.journal.entries().filter(e => e.type === JT.attention && (e.item as { kind: string }).kind === "budget").length, 1);
});

test("explicit workflow usageBudget overrides defaultUsageBudget, and hot-reloading defaultUsageBudget applies immediately", async t => {
  const f = await fixture(t, { defaultUsageBudget: { costUsd: 1.0 } }, {
    onSpawn: async () => ({ text: "ok", usage: { input: 100, output: 50, cost: { total: 1.5 } } }),
  });
  const wfExplicit = await f.workflow("main:explicit");

  // Workflow with explicit usageBudget { costUsd: 5.0 } overrides default { costUsd: 1.0 }.
  const r1 = await f.executor.run(wfExplicit.ticket("a", {}, { workflowBudget: { costUsd: 5.0 } }));
  assert.equal(r1.status, "ok");
  const r2 = await f.executor.run(wfExplicit.ticket("b", {}, { workflowBudget: { costUsd: 5.0 } }));
  assert.equal(r2.status, "ok");
  assert.equal(wfExplicit.journal.entries().filter(e => e.type === JT.attention && (e.item as { kind: string }).kind === "budget").length, 0);

  // Hot-reload test: start with NO defaultUsageBudget, spend $2.00, flip defaultUsageBudget on -> next dispatch refuses!
  const fReload = await fixture(t, {}, {
    onSpawn: async () => ({ text: "ok", usage: { input: 200, output: 100, cost: { total: 2.0 } } }),
  });
  const wf = await fReload.workflow("main:reload");
  assert.equal((await fReload.executor.run(wf.ticket("step1"))).status, "ok");

  await fReload.executor.reconfigure!(async () => {
    fReload.config.defaultUsageBudget = { costUsd: 1.5 };
    await fReload.orch.append("config", { hash: configHash(fReload.config), config: orchestratorSettings(fReload.config) });
  });

  const spawnsBefore = fReload.spawns.length;
  const blocked = await fReload.executor.run(wf.ticket("step2"));
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.error, "workflow budget reached");
  assert.equal(fReload.spawns.length, spawnsBefore, "hot-reloaded defaultUsageBudget blocks next dispatch immediately");
});

test("Engine wires defaultUsageBudget onto tickets when workflow omits usageBudget, while preserving explicit usageBudget", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "dsa-engine-budget-")));
  const cwd = join(home, "work");
  await mkdir(join(cwd, ".pi/agents"), { recursive: true });
  await writeFile(join(cwd, ".pi/agents/test.md"), "---\nname: test\ndescription: test\n---\nTest agent.");
  const ledgers = { home, orch: await openJournal(orchLedger(home)), config: { defaultUsageBudget: { costUsd: 3.5 } } as OrchestratorConfig };
  const executor = fakeExecutor(ledgers);
  const engine = new Engine(ledgers, executor, { discovery: { home, agentDir: join(home, "pi"), globalNpmRoot: null } });
  await engine.recover();
  t.after(async () => { await engine.close(); await ledgers.orch.close(); await rm(home, { recursive: true, force: true }); });

  let sseq = 0;
  const startRun = async (rid: string, key: string, body: Partial<RunBody>) => {
    const req: Request<RunBody> = {
      rid, from: "main:test", to: "orch", sseq: ++sseq, kind: "run",
      body: { cwd, source: `return await runs.run(${JSON.stringify(key)}, { agent: "test", task: "hi" });`, ...body },
    };
    await publishRequest(orchInbox(home), req);
    await engine.intake();
    const created = ledgers.orch.entries().find(e => e.type === JT.created && e.rid === rid)!;
    return engine.store.workflows.get(String(created.wid))!;
  };

  // Workflow without usageBudget leaves ticket.workflowBudget undefined so executor reads live config.defaultUsageBudget (hot-reload safe).
  const wfDefault = await startRun("run-default", "c1", {});
  await until(() => wfDefault.journal.entries().some(e => e.type === "fake-invoke"));
  assert.equal(wfDefault.journal.entries().find(e => e.type === "fake-invoke")!.workflowBudget, undefined);

  // Workflow with explicit usageBudget pins it onto ticket.workflowBudget so it overrides config.defaultUsageBudget.
  const wfOverride = await startRun("run-override", "c2", { usageBudget: { tokens: 999 } });
  await until(() => wfOverride.journal.entries().some(e => e.type === "fake-invoke"));
  assert.deepEqual(wfOverride.journal.entries().find(e => e.type === "fake-invoke")!.workflowBudget, { tokens: 999 });
});

// ---------------------------------------------------------------------------
// 3. maxWipPerOrigin queueing, isolation, release, command skip & snapshot
// ---------------------------------------------------------------------------

test("maxWipPerOrigin caps concurrent calls per origin, allows other origins, skips commands/originless, and surfaces wait reason", async t => {
  const gates = new Map<string, () => void>();
  const f = await fixture(t, { maxWipPerOrigin: 2 }, {
    async onSpawn(spec) {
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      gates.set(spec.env.DSA_CALL!, release);
      return { gate, text: `ok-${spec.env.DSA_CALL}` };
    },
  });

  // Two workflows under origin A, one under origin B, one without an origin.
  const wfA1 = await f.workflow("main:origin-A");
  const wfA2 = await f.workflow("main:origin-A");
  const wfB = await f.workflow("main:origin-B");
  const wfNoOrigin = await f.workflow(undefined);

  for (const [wf, key] of [[wfA1, "a1"], [wfA1, "a2"], [wfA2, "a3"], [wfB, "b1"], [wfNoOrigin, "n1"]] as const) {
    await wf.journal.append("call", { key, gen: 1, pos: 0, spec: { agent: "worker", task: `t-${key}` } });
  }

  // Launch 3 calls for origin A (cap = 2): first 2 run, 3rd queues politely.
  const pA1 = f.executor.run(wfA1.ticket("a1"));
  const pA2 = f.executor.run(wfA1.ticket("a2"));
  await until(() => gates.size === 2);
  const pA3 = f.executor.run(wfA2.ticket("a3"));
  await delay(60);
  assert.equal(gates.size, 2, "origin A capped at 2 concurrent agent executions");
  assert.equal(gates.has(`${wfA2.wid}@1/a3@1`), false, "3rd call for origin A is queued");

  // Snapshot, statusBrief, and waiting events all surface maxWipPerOrigin (2/2) for the queued call.
  const snapA2 = workflowSnapshot(f.home, wfA2.wid);
  const queuedA3 = snapA2.calls.find(c => c.key === "a3");
  assert.equal(queuedA3?.phase, "queued");
  assert.equal(queuedA3?.queuedFor?.reason, "slot");
  assert.equal(queuedA3?.queuedFor?.detail, "maxWipPerOrigin (2/2)");
  const brief = statusBrief(f.home);
  assert.ok(brief.active.some(w => w.wid === wfA2.wid && w.calls.some(c => c.queued === "maxWipPerOrigin (2/2)")));
  const originsMap = new Map<string, string>([
    [wfA1.wid, "main:origin-A"], [wfA2.wid, "main:origin-A"], [wfB.wid, "main:origin-B"],
  ]);
  const waits = waitsOf(foldWaits(wfA2.wid, wfA2.journal.entries()), {
    now: Date.now(), ledger: foldLedger(emptyLedger(), f.orch.entries()), origins: originsMap,
  });
  assert.equal(waits.get(`${wfA2.wid}@1/a3@1`)?.reason, "slot");
  assert.equal(waits.get(`${wfA2.wid}@1/a3@1`)?.detail, "maxWipPerOrigin (2/2)");

  // Origin B is NOT blocked while origin A is saturated.
  const pB1 = f.executor.run(wfB.ticket("b1"));
  await until(() => gates.has(`${wfB.wid}@1/b1@1`));

  // Workflow without an origin is NOT blocked.
  const pNoOrigin = f.executor.run(wfNoOrigin.ticket("n1"));
  await until(() => gates.has(`${wfNoOrigin.wid}@1/n1@1`));

  // Command call under saturated origin A runs immediately without waiting on maxWipPerOrigin.
  const cmdTicket = wfA1.ticket("cmd1", { command: [process.execPath, "-e", "console.log('cmd-ok')"] });
  const cmdResult = await f.executor.run(cmdTicket);
  assert.equal(cmdResult.status, "ok");
  assert.match(cmdResult.output, /cmd-ok/);

  // Releasing one call of origin A lets origin A's 3rd call start cleanly.
  gates.get(`${wfA1.wid}@1/a1@1`)!();
  await until(() => gates.has(`${wfA2.wid}@1/a3@1`));

  for (const release of gates.values()) release();
  const results = await Promise.all([pA1, pA2, pA3, pB1, pNoOrigin]);
  assert.ok(results.every(r => r.status === "ok"), "all calls finish cleanly without failing");
});

// ---------------------------------------------------------------------------
// 4. freezePaths refusal
// ---------------------------------------------------------------------------

test("freezePaths refuses writer calls inside frozen prefix, allows sibling prefix, read-only calls, and commands", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dsa-freeze-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const frozenDir = join(root, "foo", "bar");
  const nestedDir = join(frozenDir, "sub");
  const siblingDir = join(root, "foo", "bar2");
  const symlinkToFrozen = join(root, "link-to-bar");
  await mkdir(nestedDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  await symlink(frozenDir, symlinkToFrozen);

  let prepares = 0, beforeSeals = 0;
  // Configure frozen path with a trailing slash to verify normalization.
  const f = await fixture(t, { freezePaths: [`${frozenDir}/`] }, {
    onPrepare: () => { prepares++; },
    onBeforeSeal: () => { beforeSeals++; },
  });
  const wf = await f.workflow("main:freeze");

  // 1) Writer call with cwd === frozenDir -> refused cleanly without prepare/beforeSeal/spawn.
  const rExact = await f.executor.run(wf.ticket("exact", { task: "edit", gate: "echo should-not-run" }, { cwd: frozenDir }));
  assert.equal(rExact.status, "failed");
  assert.equal(rExact.error, `frozen-path:${resolve(frozenDir)}`);
  assert.equal(f.spawns.length, 0);
  assert.equal(prepares, 0);
  assert.equal(beforeSeals, 0);

  // 2) Writer call inside nested subdir -> refused cleanly.
  const rNested = await f.executor.run(wf.ticket("nested", { task: "edit" }, { cwd: nestedDir }));
  assert.equal(rNested.status, "failed");
  assert.equal(rNested.error, `frozen-path:${resolve(frozenDir)}`);
  assert.equal(f.spawns.length, 0);

  // 3) Writer call through symlink (including nonexistent child subdir) -> refused cleanly.
  const rSymlink = await f.executor.run(wf.ticket("symlink", { task: "edit" }, { cwd: join(symlinkToFrozen, "future-dir") }));
  assert.equal(rSymlink.status, "failed");
  assert.equal(rSymlink.error, `frozen-path:${resolve(frozenDir)}`);
  assert.equal(f.spawns.length, 0);

  // 4) Writer call in sibling prefix /foo/bar2 -> ALLOWED (must not falsely match /foo/bar).
  const rSibling = await f.executor.run(wf.ticket("sibling", { task: "edit" }, { cwd: siblingDir }));
  assert.equal(rSibling.status, "ok");
  assert.equal(f.spawns.length, 1);

  // 5) Read-only call via writer: false inside frozen path -> ALLOWED.
  const rWriterFalse = await f.executor.run(wf.ticket("ro-flag", { task: "inspect", writer: false }, { cwd: nestedDir }));
  assert.equal(rWriterFalse.status, "ok");
  assert.equal(f.spawns.length, 2);

  // 6) Read-only agent (tools without edit/write) inside frozen path -> ALLOWED.
  const roAgent = { ...baseAgent, name: "reviewer", tools: ["read", "grep", "find", "ls"] };
  const rRoTools = await f.executor.run(wf.ticket("ro-tools", { agent: "reviewer", task: "review" }, { cwd: nestedDir, agent: roAgent }));
  assert.equal(rRoTools.status, "ok");
  assert.equal(f.spawns.length, 3);

  // 7) Command call inside frozen path -> ALLOWED (unaffected).
  const rCmd = await f.executor.run(wf.ticket("cmd-frozen", { command: [process.execPath, "-e", "console.log('cmd-allowed')"] }, { cwd: nestedDir }));
  assert.equal(rCmd.status, "ok");
  assert.match(rCmd.output, /cmd-allowed/);

  // Unit helper checks for isWriterCall & matchedFreezePath edge cases.
  assert.equal(isWriterCall({ spec: { agent: "a", task: "t" }, agent: baseAgent }), true);
  assert.equal(isWriterCall({ spec: { agent: "a", task: "t", writer: false }, agent: baseAgent }), false);
  assert.equal(isWriterCall({ spec: { agent: "a", task: "t", writer: true, tools: ["read"] }, agent: baseAgent }), true);
  assert.equal(isWriterCall({ spec: { agent: "a", task: "t", tools: ["read", "bash"] }, agent: baseAgent }), false);
  assert.equal(isWriterCall({ spec: { agent: "a", task: "t", tools: ["read", "edit"] }, agent: baseAgent }), true);
  assert.equal(await matchedFreezePath(join(frozenDir, "..weird"), [frozenDir]), resolve(frozenDir));
  assert.equal(await matchedFreezePath(siblingDir, [frozenDir]), undefined);
  assert.equal(await matchedFreezePath(frozenDir, undefined), undefined);
  assert.equal(await matchedFreezePath(frozenDir, []), undefined);
});

test("R1 regressions: hot-reloaded defaultUsageBudget and freezePaths apply to queued calls, and freezePaths blocks isolated worktree target before creation", async t => {
  const { watchConfig } = await import("../../../src/orchestrator/config.ts");
  const { prepareWorktree } = await import("../../../src/orchestrator/executor/effects/prepare.ts");
  const { execFileSync } = await import("node:child_process");

  // 1) Queued call sees hot-reloaded defaultUsageBudget drop (10 -> 1) and refuses without spawning.
  {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const f = await fixture(t, { maxRunning: 1, defaultUsageBudget: { costUsd: 10 } }, {
      onSpawn: async spec => spec.env.DSA_CALL!.includes("/holder@") ? { gate } : { usage: { cost: { total: 2 } } },
    });
    const wf = await f.workflow("main:r1-budget");
    const cfgPath = join(f.home, "config.json");
    const watcher = watchConfig({ path: cfgPath, stamp: "missing", config: f.config, orch: f.orch, apply: op => f.executor.reconfigure!(op) });
    t.after(() => watcher.stop());

    const spent = await f.executor.run(wf.ticket("spent"));
    assert.equal(spent.usage?.costUsd, 2);

    const holder = (await f.workflow("main:holder")).ticket("holder", { writer: false });
    const running = f.executor.run(holder);
    try {
      await until(() => f.spawns.some(s => s.env.DSA_CALL === holder.callId));
      const base = wf.ticket("queued");
      const engineTicket = (Engine.prototype as unknown as { ticket: (st: unknown, e: unknown) => CallTicket }).ticket.call(
        { ledgers: { config: f.config } },
        { wf: { wid: wf.wid, revision: 1, cwd: f.home, journal: wf.journal, pins: { agents: [baseAgent] } } },
        { type: "call", key: base.key, gen: 1, spec: base.spec },
      );
      assert.equal(engineTicket.workflowBudget, undefined);
      const pending = f.executor.run(engineTicket);
      await until(() => wf.journal.entries().some(e => e.type === JT.exec && e.call === engineTicket.callId));

      await writeFile(cfgPath, JSON.stringify({ ...f.config, defaultUsageBudget: { costUsd: 1 } }));
      await watcher.check();
      release();
      const res = await pending;
      assert.equal(res.status, "failed");
      assert.equal(res.error, "workflow budget reached");
      assert.equal(f.spawns.some(s => s.env.DSA_CALL === engineTicket.callId), false);
    } finally {
      release();
      await running;
    }
  }

  // 2) Queued writer sees hot-reloaded freezePaths and refuses cleanly after slot release without spawning.
  {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const f = await fixture(t, { maxRunning: 1 }, {
      onSpawn: async spec => spec.env.DSA_CALL!.includes("/holder@") ? { gate } : { text: "should-not-run" },
    });
    const wf = await f.workflow("main:r1-freeze");
    const cfgPath = join(f.home, "config.json");
    const watcher = watchConfig({ path: cfgPath, stamp: "missing", config: f.config, orch: f.orch, apply: op => f.executor.reconfigure!(op) });
    t.after(() => watcher.stop());

    const holder = (await f.workflow("main:holder2")).ticket("holder", { writer: false });
    const running = f.executor.run(holder);
    try {
      await until(() => f.spawns.some(s => s.env.DSA_CALL === holder.callId));
      const queued = wf.ticket("queued-writer");
      const pending = f.executor.run(queued);
      await until(() => wf.journal.entries().some(e => e.type === JT.exec && e.call === queued.callId));

      await writeFile(cfgPath, JSON.stringify({ ...f.config, freezePaths: [queued.cwd] }));
      await watcher.check();
      release();
      const res = await pending;
      assert.equal(res.status, "failed");
      assert.equal(res.error, `frozen-path:${resolve(queued.cwd)}`);
      assert.equal(f.spawns.some(s => s.env.DSA_CALL === queued.callId), false);
    } finally {
      release();
      await running;
    }
  }

  // 3) Isolated worktree targeting a frozen .dsa subtree is refused before git creates the worktree.
  {
    const home = await realpath(await mkdtemp(join(tmpdir(), "dsa-wt-freeze-")));
    const repoDir = join(home, "repo");
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["-C", repoDir, "init", "-q"]);
    execFileSync("git", ["-C", repoDir, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"]);
    const frozenSub = join(repoDir, ".dsa");
    const orch = await openJournal(orchLedger(home));
    const config: OrchestratorConfig = { freezePaths: [frozenSub] };
    const spawns: SpawnSpec[] = [];
    const containment: Containment = {
      async spawn(spec) { spawns.push(spec); throw new Error("should not spawn"); },
      async scan(known: ReadonlyMap<string, readonly ProcInfo[]>) { return new Map([...known.keys()].map(exec => [exec, []])); },
      async fence() {},
    };
    const effects: CallEffects = {
      async prepare(ticket) { return { cwd: await prepareWorktree(ticket) }; },
      async beforeSeal(_t, _e, r) { return r; },
      async afterSeal() {},
      async recover() {},
    };
    const executor = createExecutor({ home, orch, config }, { containment, effects, memory: async () => 1e6, sweepMs: 60_000 });
    t.after(async () => { await executor.shutdown(); await orch.close(); await rm(home, { recursive: true, force: true }); });

    const wid = ulid();
    const journal = await openJournal(journalPath(home, wid));
    t.after(() => journal.close());
    await orch.append(JT.created, { rid: `r-${wid}`, wid, origin: "main:wt-freeze" });
    await journal.append("call", { key: "isolated", gen: 1, pos: 0, spec: { agent: "worker", task: "edit", isolation: "worktree" } });

    const ticket: CallTicket = {
      wid, widRev: `${wid}@1`, key: "isolated", gen: 1, callId: `${wid}@1/isolated@1`,
      spec: { agent: "worker", task: "edit", isolation: "worktree" },
      agent: baseAgent, cwd: repoDir, journal,
    };
    const res = await executor.run(ticket);
    assert.equal(res.status, "failed");
    assert.equal(res.error, `frozen-path:${resolve(frozenSub)}`);
    assert.equal(spawns.length, 0);
    assert.equal(journal.entries().some(e => e.type === "wt-created"), false);
  }
});
