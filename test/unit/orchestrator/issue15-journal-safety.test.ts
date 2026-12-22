import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JournalCorrupt,
  crc32,
  frameLine,
  journalEntryAt,
  openJournal,
  readJournalFold,
  readJournalRecord,
  readJournalSnapshot,
  readJournalUncached,
} from '../../../src/kernel/journal.ts';
import { EventLog, readPage } from '../../../src/events/log.ts';
import { Engine } from '../../../src/orchestrator/engine.ts';
import type { EvaluatorTransport } from '../../../src/orchestrator/evaluator-client.ts';
import createExecutor from '../../../src/orchestrator/executor/index.ts';
import { emptyLedger, foldLedger, holdings } from '../../../src/orchestrator/ledger.ts';
import { main } from '../../../src/orchestrator/main.ts';
import { readSettled, settledIndexPath } from '../../../src/orchestrator/settled.ts';
import { snapshotFromEntries } from '../../../src/orchestrator/snapshot.ts';
import { eventsLog, journalPath, orchLedger, pinnedDir, workflowDir } from '../../../src/paths.ts';
import { JT, type Containment, type Entry, type Spawned } from '../../../src/types.ts';
import { fakeExecutor } from './engine/fake.ts';

async function tempHome(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsa-issue15-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function framed(seq: number, type: string, fields: Record<string, unknown> = {}): string {
  return frameLine(JSON.stringify({ ...fields, seq, ts: Date.now(), type }));
}

function noopContainment(fenced: string[] = []): Containment {
  return {
    spawn: async () => { throw new Error('unused'); },
    scan: async () => new Map(),
    fence: async (exec: string) => { fenced.push(exec); },
  } as unknown as Containment;
}

test('JournalCorrupt includes file path and exact byte offset across all journal readers', async t => {
  const home = await tempHome(t), path = join(home, 'sample.jsonl');
  const line1 = framed(1, 'alpha', { n: 1 });
  const line2 = framed(2, 'beta', { n: 2 });
  // Prime the snapshot cache on a valid 2-line file, then append a backwards-seq line followed by another line
  // so incremental readJournalRecord hits corruption at byte = line1.length + line2.length.
  await writeFile(path, line1 + line2);
  assert.equal(readJournalSnapshot(path).length, 2);

  const badOffset = Buffer.byteLength(line1 + line2);
  const badLine = framed(1, 'backwards', { n: 99 });
  const tailLine = framed(3, 'after', { n: 3 });
  await appendFile(path, badLine + tailLine);

  const expectCorrupt = (err: unknown): boolean => {
    assert.ok(err instanceof JournalCorrupt, `expected JournalCorrupt, got ${String(err)}`);
    assert.equal(err.path, path);
    assert.equal(err.byte, badOffset);
    assert.match(err.message, /Journal corruption at byte/);
    assert.ok(err.message.includes(path), `expected path in message: ${err.message}`);
    return true;
  };

  assert.throws(() => readJournalRecord(path), expectCorrupt);
  assert.throws(() => readJournalSnapshot(path), expectCorrupt);
  assert.throws(() => readJournalUncached(path), expectCorrupt);
  assert.throws(() => readJournalFold(path, undefined, () => 0, s => s), expectCorrupt);
  await assert.rejects(openJournal(path), expectCorrupt);

  // journalEntryAt with bad CRC or valid CRC + broken JSON also reports JournalCorrupt with path and byte offset.
  const badFramePath = join(home, 'bad-frame.jsonl');
  await writeFile(badFramePath, line1 + '00000000 {"seq":2,"ts":1,"type":"bad"}\n');
  assert.throws(() => journalEntryAt(badFramePath, Buffer.byteLength(line1)), (err: unknown) => {
    assert.ok(err instanceof JournalCorrupt);
    assert.equal(err.path, badFramePath);
    assert.equal(err.byte, Buffer.byteLength(line1));
    return true;
  });
  const badJsonBody = '{not-json';
  const badJsonPath = join(home, 'bad-json.jsonl');
  await writeFile(badJsonPath, line1 + `${crc32(Buffer.from(badJsonBody))} ${badJsonBody}\n`);
  assert.throws(() => journalEntryAt(badJsonPath, Buffer.byteLength(line1)), (err: unknown) => {
    assert.ok(err instanceof JournalCorrupt);
    assert.equal(err.path, badJsonPath);
    assert.equal(err.byte, Buffer.byteLength(line1));
    return true;
  });
});

test('an open (non-resting) journal refuses to append if another writer modified the file', async t => {
  const home = await tempHome(t), path = join(home, 'concurrent.jsonl');
  const writerA = await openJournal(path);
  writerA.resting = false;
  await writerA.append('one', { who: 'A' });
  assert.equal(writerA.descriptorOpen, true);

  // Simulate a second process opening and appending to the same journal file.
  const writerB = await openJournal(path);
  await writerB.append('two', { who: 'B' });
  await writerB.close();
  const afterB = await readFile(path, 'utf8');

  // writerA still has its descriptor open with a stale size/count: it must reject without writing a single byte.
  await assert.rejects(writerA.append('stale-1', { who: 'A' }), /Journal changed while open/);
  assert.equal(await readFile(path, 'utf8'), afterB, 'rejected append must leave file untouched');

  // The stale handle stays permanently poisoned: subsequent appends also fail instead of corrupting the file.
  await assert.rejects(writerA.append('stale-2', { who: 'A' }), /Journal changed while open/);
  assert.equal(await readFile(path, 'utf8'), afterB);
  assert.deepEqual(readJournalSnapshot(path).map(e => [e.seq, e.type]), [[1, 'one'], [2, 'two']]);
  await writerA.close();
});

test('Engine.close still shuts down executor and closes workflow journals when evaluator.close throws', async t => {
  const home = await tempHome(t);
  await mkdir(join(home, 'project/.pi/agents'), { recursive: true });
  await writeFile(join(home, 'project/.pi/agents/test.md'), '---\nname: test\ndescription: Test\n---\nSynthetic.');
  const orch = await openJournal(orchLedger(home));
  t.after(() => orch.close().catch(() => {}));

  let shutdownRan = false;
  const evaluator: EvaluatorTransport = {
    async start() {},
    send() {},
    async close() { throw new Error('Fence timeout: eval:01TEST'); },
  };
  const ledgers = { home, config: {}, orch };
  const baseExec = fakeExecutor(ledgers);
  const executor = {
    ...baseExec,
    async shutdown() { shutdownRan = true; await baseExec.shutdown(); },
  };
  const engine = new Engine(ledgers, executor, {
    evaluator,
    discovery: { home, agentDir: join(home, 'config'), globalNpmRoot: null },
  });

  // Seed one workflow via create-intent and recover it so store holds an open journal handle.
  await orch.append('create-intent', {
    rid: 'r1', wid: '01CLOSEWF00000000000000000', origin: 'main:s1', cwd: join(home, 'project'),
    pins: { source: 'emit("ok")', args: null, agents: [], inputs: {} },
  });
  await engine.recover();
  const wf = (engine as unknown as { store: { workflows: Map<string, { journal: { closed: boolean } }> } }).store.workflows.get('01CLOSEWF00000000000000000')!;
  assert.equal(wf.journal.closed, false);

  await assert.rejects(engine.close(), /Fence timeout: eval:01TEST/);
  assert.equal(shutdownRan, true, 'executor.shutdown must run even when evaluator.close throws');
  assert.equal(wf.journal.closed, true, 'workflow journal must be closed even when evaluator.close throws');
});

test('main() records error exit, runs executor shutdown, and releases lock when recovery fails with a throwing evaluator.close', async t => {
  const home = await tempHome(t);
  let shutdownRan = false;
  const evaluator: EvaluatorTransport = {
    async start() { throw new Error('Fence timeout: eval:01STUCK'); },
    send() {},
    async close() { throw new Error('Fence timeout: eval:01STUCK'); },
  };
  await assert.rejects(
    main({
      home,
      config: { k: { idleExitMs: 50 } },
      evaluator,
      discovery: { home, agentDir: join(home, 'config'), globalNpmRoot: null },
      executor: ledgers => {
        const base = fakeExecutor(ledgers);
        return { ...base, async shutdown() { shutdownRan = true; await base.shutdown(); } };
      },
    }),
    /Fence timeout: eval:01STUCK/,
  );
  assert.equal(shutdownRan, true, 'executor.shutdown must complete before lock release');
  const lastExit = readJournalSnapshot(orchLedger(home)).findLast(e => e.type === 'orchestrator-exit');
  assert.equal(lastExit?.reason, 'error');
  assert.match(String(lastExit?.error), /Fence timeout: eval:01STUCK/);

  // Lock was released cleanly: a subsequent orchestrator start acquires it and exits idle.
  await main({
    home,
    config: { k: { idleExitMs: 50 } },
    discovery: { home, agentDir: join(home, 'config'), globalNpmRoot: null },
    executor: ledgers => fakeExecutor(ledgers),
  });
  assert.equal(readJournalSnapshot(orchLedger(home)).findLast(e => e.type === 'orchestrator-exit')?.reason, 'idle');
});

test('Store.recover quarantines a corrupt workflow journal, releases orphaned holds, and recovers healthy workflows', async t => {
  const home = await tempHome(t), project = join(home, 'project');
  await mkdir(join(project, '.pi/agents'), { recursive: true });
  await writeFile(join(project, '.pi/agents/test.md'), '---\nname: test\ndescription: Test\n---\nSynthetic.');
  const discovery = { home, agentDir: join(home, 'config'), globalNpmRoot: null };

  // Seed two workflows in orchestrator.jsonl: one corrupt (with backwards seq + prior revise-intent + orphaned holds)
  // and one healthy workflow that should recover normally.
  const badWid = '01BADWF0000000000000000000';
  const goodWid = '01GOODWF000000000000000000';
  const orch = await openJournal(orchLedger(home));
  await orch.append('create-intent', {
    rid: 'r-bad', wid: badWid, origin: 'main:s1', cwd: project, name: 'bad-wf',
    pins: { source: 'emit("never")', args: null, agents: [], inputs: {} },
  });
  await orch.append(JT.created, { rid: 'r-bad', wid: badWid, origin: 'main:s1' });
  await orch.append('revise-intent', {
    rid: 'r-bad-rev2', wid: badWid, revision: 2,
    pins: { source: 'emit("never-rev2")', args: null, agents: [], inputs: {} },
  });
  await orch.append('hold', { pool: 'memory', slot: 0, exec: `${badWid}@1/a@1#1.1` });
  await orch.append('hold', { pool: 'prov', slot: 0, exec: `${badWid}@1/a@1#1.1` });
  await orch.append('writer-hold', { root: project, call: `${badWid}@1/a@1` });

  await orch.append('create-intent', {
    rid: 'r-good', wid: goodWid, origin: 'main:s1', cwd: project, name: 'good-wf',
    pins: { source: 'emit("still-alive")', args: null, agents: [], inputs: {} },
  });
  await orch.append(JT.created, { rid: 'r-good', wid: goodWid, origin: 'main:s1' });
  await orch.close();

  // Write a corrupt workflow journal for badWid (valid CRCs, backwards seq just like issue #15).
  await mkdir(workflowDir(home, badWid), { recursive: true });
  const badPath = journalPath(home, badWid);
  const corruptBytes =
    framed(1, 'wf-created', { rid: 'r-bad', origin: 'main:s1', cwd: project, revision: 1, name: 'bad-wf' }) +
    framed(2, 'fence-failed', { exec: `${badWid}@1/a@1#1.1`, error: 'Fence timeout' }) +
    framed(1, 'fence-failed', { exec: `${badWid}@1/a@1#1.1`, error: 'Fence timeout' }) +
    framed(3, 'recovered', { exec: `${badWid}@1/a@1#1.1` });
  await writeFile(badPath, corruptBytes);

  // Write a valid completed journal for goodWid.
  await mkdir(workflowDir(home, goodWid), { recursive: true });
  await writeFile(
    journalPath(home, goodWid),
    framed(1, 'wf-created', { rid: 'r-good', origin: 'main:s1', cwd: project, revision: 1, name: 'good-wf' }) +
    framed(2, JT.done, { status: 'done', result: 'ok' }),
  );

  // Run recovery with the real executor + noop containment (so orphan fence/release logic executes end-to-end).
  t.mock.method(console, 'error', () => {});
  const fenced: string[] = [];
  const evaluator: EvaluatorTransport = { async start() {}, send() {}, async close() {} };
  const orch2 = await openJournal(orchLedger(home));
  const ledgers = { home, config: {}, orch: orch2 };
  const executor = createExecutor(ledgers, { containment: noopContainment(fenced) });
  const engine = new Engine(ledgers, executor, { evaluator, discovery });
  const rec = await engine.recover();
  await engine.close();
  await orch2.close();

  assert.equal(rec.workflows, 2, 'both workflows recovered without crashing the orchestrator');

  // Corrupt file was preserved aside with its exact original bytes.
  const files = await readdir(workflowDir(home, badWid));
  const quarantinedFile = files.find(f => f.startsWith('journal.jsonl.corrupt-'));
  assert.ok(quarantinedFile, `expected journal.jsonl.corrupt-* in ${files.join(', ')}`);
  assert.equal(await readFile(join(workflowDir(home, badWid), quarantinedFile!), 'utf8'), corruptBytes);

  // Replacement journal marks only badWid as failed, keeps revision >= prior revise-intent, and emits finished attention.
  const badEntries = readJournalSnapshot(badPath);
  const badSnap = snapshotFromEntries(badWid, badEntries);
  assert.equal(badSnap.status, 'failed');
  assert.equal(badEntries.findLast(e => e.type === 'revised')?.revision, 2, 'old revise-intent must not resurrect quarantined workflow');
  assert.match(badSnap.error ?? '', /Journal corruption at byte/);
  assert.ok((badSnap.error ?? '').includes(quarantinedFile!), 'error names the quarantined file');
  assert.ok(badEntries.some(e => e.type === JT.attention && (e.item as { id?: string }).id === `finished:${badWid}`));

  // Orphaned execution was fenced by tag, and both provider/memory slots and writer-hold were released.
  assert.ok(fenced.includes(`${badWid}@1/a@1#1.1`), `expected orphaned exec to be fenced, got ${fenced.join(', ')}`);
  const state = foldLedger(emptyLedger(), readJournalSnapshot(orchLedger(home)));
  assert.equal(holdings(state).filter(h => String(h.exec).startsWith(`${badWid}@`)).length, 0);
  assert.equal([...state.writers.values()].filter(w => w.call.startsWith(`${badWid}@`)).length, 0);

  // Healthy workflow stays done and untouched.
  const goodSnap = snapshotFromEntries(goodWid, readJournalSnapshot(journalPath(home, goodWid)));
  assert.equal(goodSnap.status, 'done');

  // Second recovery stays completely clean and creates no second quarantine file.
  const orch3 = await openJournal(orchLedger(home));
  const engine2 = new Engine({ home, config: {}, orch: orch3 }, createExecutor({ home, config: {}, orch: orch3 }, { containment: noopContainment() }), { evaluator, discovery });
  await engine2.recover();
  await engine2.close();
  await orch3.close();
  assert.equal((await readdir(workflowDir(home, badWid))).filter(f => f.startsWith('journal.jsonl.corrupt-')).length, 1);
});

test('interrupted quarantine (corrupt-* exists, journal.jsonl missing) finishes failing instead of re-running workflow', async t => {
  const home = await tempHome(t), project = join(home, 'project');
  await mkdir(join(project, '.pi/agents'), { recursive: true });
  await writeFile(join(project, '.pi/agents/test.md'), '---\nname: test\ndescription: Test\n---\nSynthetic.');
  const wid = '01INTERR000000000000000000';
  const orch = await openJournal(orchLedger(home));
  await orch.append('create-intent', {
    rid: 'r-int', wid, origin: 'main:s1', cwd: project,
    pins: { source: 'emit("must-not-run")', args: null, agents: [], inputs: {} },
  });
  await orch.append(JT.created, { rid: 'r-int', wid, origin: 'main:s1' });
  await orch.close();

  // Simulate crash right after rename(journal.jsonl, journal.jsonl.corrupt-...) before replacement was moved in.
  await mkdir(workflowDir(home, wid), { recursive: true });
  await writeFile(join(workflowDir(home, wid), 'journal.jsonl.corrupt-1700000000000'), 'corrupt-bytes\n');

  t.mock.method(console, 'error', () => {});
  let started = false;
  const evaluator: EvaluatorTransport = {
    async start() {},
    send(msg) { if (msg.t === 'start') started = true; },
    async close() {},
  };
  const orch2 = await openJournal(orchLedger(home));
  const engine = new Engine({ home, config: {}, orch: orch2 }, createExecutor({ home, config: {}, orch: orch2 }, { containment: noopContainment() }), {
    evaluator,
    discovery: { home, agentDir: join(home, 'config'), globalNpmRoot: null },
  });
  await engine.recover();
  await engine.close();
  await orch2.close();

  assert.equal(started, false, 'interrupted quarantine must never re-run the workflow script');
  const snap = snapshotFromEntries(wid, readJournalSnapshot(journalPath(home, wid)));
  assert.equal(snap.status, 'failed');
  assert.match(snap.error ?? '', /journal\.jsonl\.corrupt-1700000000000/);
});

test('quarantine keeps slots, writer locks (including writer:true commands), and settled blocked until fence succeeds', async t => {
  const home = await tempHome(t), project = join(home, 'project');
  await mkdir(join(project, '.pi/agents'), { recursive: true });
  await writeFile(join(project, '.pi/agents/test.md'), '---\nname: test\ndescription: Test\n---\nSynthetic.');
  const discovery = { home, agentDir: join(home, 'config'), globalNpmRoot: null };
  const wid = '01STUCKWF00000000000000000';
  const agentCall = `${wid}@1/agent@1`, agentExec = `${agentCall}#1.1`;
  const cmdCall = `${wid}@1/cmd@1`, cmdExec1 = `command:${cmdCall}#1`;
  const orch = await openJournal(orchLedger(home));
  await orch.append('create-intent', {
    rid: 'r-stuck', wid, origin: 'main:s1', cwd: project,
    pins: { source: 'emit("x")', args: null, agents: [], inputs: {} },
  });
  await orch.append(JT.created, { rid: 'r-stuck', wid, origin: 'main:s1' });
  await orch.append('hold', { pool: 'prov', slot: 0, exec: agentExec });
  await orch.append('writer-hold', { root: join(project, 'a'), call: agentCall });
  await orch.append('writer-hold', { root: join(project, 'cmd'), call: cmdCall });
  await orch.close();

  await mkdir(workflowDir(home, wid), { recursive: true });
  await writeFile(
    journalPath(home, wid),
    framed(1, 'wf-created', { rid: 'r-stuck', origin: 'main:s1', cwd: project, revision: 1 }) +
    framed(1, 'bad', {}) +
    framed(2, 'after', {}),
  );

  // First recovery: fencing both the agent exec and the writer:true command times out.
  t.mock.method(console, 'error', () => {});
  const evaluator: EvaluatorTransport = { async start() {}, send() {}, async close() {} };
  const fenceCalls: string[] = [];
  let failFence = true;
  const containment: Containment = {
    spawn: async () => { throw new Error('unused'); },
    scan: async () => new Map(),
    fence: async (exec: string) => {
      fenceCalls.push(exec);
      if (failFence && (exec === agentExec || exec === cmdExec1)) throw new Error(`Fence timeout: ${exec}`);
    },
  } as unknown as Containment;

  const orch1 = await openJournal(orchLedger(home));
  const engine1 = new Engine({ home, config: {}, orch: orch1 }, createExecutor({ home, config: {}, orch: orch1 }, { containment }), { evaluator, discovery });
  await engine1.recover();
  await engine1.close();
  await orch1.close();

  const after1 = foldLedger(emptyLedger(), readJournalSnapshot(orchLedger(home)));
  assert.equal(holdings(after1).filter(h => h.exec === agentExec).length, 1, 'timed-out agent slot stays held');
  assert.equal(after1.writers.get(join(project, 'a'))?.call, agentCall, 'timed-out agent writer-hold stays held');
  assert.equal(after1.writers.get(join(project, 'cmd'))?.call, cmdCall, 'timed-out writer:true command writer-hold stays held');
  assert.equal(readSettled(home, wid), undefined, 'workflow must not settle while quarantine-exec fences are pending');

  // Second recovery: processes have exited so fences now succeed, releasing slots, writer locks, and allowing settle.
  failFence = false;
  fenceCalls.length = 0;
  const orch2 = await openJournal(orchLedger(home));
  const engine2 = new Engine({ home, config: {}, orch: orch2 }, createExecutor({ home, config: {}, orch: orch2 }, { containment }), { evaluator, discovery });
  await engine2.recover();
  await engine2.close();
  await orch2.close();

  assert.ok(fenceCalls.includes(agentExec), 'second recovery retried agent fence');
  assert.ok(fenceCalls.includes(cmdExec1), 'second recovery retried command fence');
  const after2 = foldLedger(emptyLedger(), readJournalSnapshot(orchLedger(home)));
  assert.equal(holdings(after2).filter(h => h.exec === agentExec).length, 0, 'slot released after fence succeeded');
  assert.equal(after2.writers.has(join(project, 'a')), false, 'agent writer-hold released after fence succeeded');
  assert.equal(after2.writers.has(join(project, 'cmd')), false, 'command writer-hold released after fence succeeded');
  assert.ok(readSettled(home, wid), 'workflow settles once all quarantine-exec fences succeed');
});

test('quarantine resets event pump watermark for workflow-done and survives missing pins across restarts', async t => {
  const home = await tempHome(t), project = join(home, 'project');
  await mkdir(join(project, '.pi/agents'), { recursive: true });
  await writeFile(join(project, '.pi/agents/test.md'), '---\nname: test\ndescription: Test\n---\nSynthetic.');
  const discovery = { home, agentDir: join(home, 'config'), globalNpmRoot: null };
  const wid = '01EVPINWF00000000000000000';

  // Seed a create-intent referencing a missing staging snapshot and missing pins.json.
  const orch = await openJournal(orchLedger(home));
  await orch.append('create-intent', {
    rid: 'r-evpin', wid, origin: 'main:s1', cwd: project,
    snapshot: { path: 'staging/r-evpin/snapshot.json', hash: 'deadbeef' },
  });
  await orch.append(JT.created, { rid: 'r-evpin', wid, origin: 'main:s1' });
  await orch.close();

  // Persist a high event-log watermark (9) for wid before corruption.
  const openedLog = await EventLog.open(eventsLog(home));
  await openedLog.log.append([], new Map([[wid, 9], ['orch', 2]]));
  await openedLog.log.close();

  await mkdir(workflowDir(home, wid), { recursive: true });
  await writeFile(
    journalPath(home, wid),
    framed(1, 'wf-created', { rid: 'r-evpin', origin: 'main:s1', cwd: project, revision: 1 }) +
    framed(1, 'bad', {}) +
    framed(2, 'after', {}),
  );

  t.mock.method(console, 'error', () => {});
  const evaluator: EvaluatorTransport = { async start() {}, send() {}, async close() {} };

  // First recovery: quarantines with missing pins/snapshot AND emits workflow-done despite prior watermark=9.
  const orch1 = await openJournal(orchLedger(home));
  const engine1 = new Engine({ home, config: {}, orch: orch1 }, createExecutor({ home, config: {}, orch: orch1 }, { containment: noopContainment() }), { evaluator, discovery });
  await engine1.recover();
  await engine1.close();
  await orch1.close();

  const page1 = readPage(eventsLog(home), 0, 100);
  const doneEvents1 = page1?.events.filter(e => e.wid === wid && e.type === 'workflow-done') ?? [];
  assert.equal(doneEvents1.length, 1, 'event stream must emit workflow-done for quarantined workflow despite prior high watermark');
  assert.equal((doneEvents1[0] as { status?: string })?.status, 'failed');

  // Second recovery (lazy/settled path) AND third recovery (eager path with settled removed): both succeed with missing pins & snapshot.
  for (const dropSettled of [false, true]) {
    if (dropSettled) {
      await rm(join(home, 'cache', 'settled', `${wid}.json`), { force: true });
      await rm(settledIndexPath(home), { force: true });
    }
    await rm(pinnedDir(home, wid), { recursive: true, force: true });
    const orchN = await openJournal(orchLedger(home));
    const engineN = new Engine({ home, config: {}, orch: orchN }, createExecutor({ home, config: {}, orch: orchN }, { containment: noopContainment() }), { evaluator, discovery });
    await engineN.recover();
    await engineN.close();
    await orchN.close();
  }
  const pageAfter = readPage(eventsLog(home), 0, 100);
  assert.equal(pageAfter?.events.filter(e => e.wid === wid && e.type === 'workflow-done').length, 1, 'subsequent restarts do not duplicate workflow-done');
});

test('quarantine-exec releases slot after crash between fenced and release, and blocks prune on non-timeout fence error', async t => {
  const home = await tempHome(t), project = join(home, 'project');
  await mkdir(join(project, '.pi/agents'), { recursive: true });
  await writeFile(join(project, '.pi/agents/test.md'), '---\nname: test\ndescription: Test\n---\nSynthetic.');
  const discovery = { home, agentDir: join(home, 'config'), globalNpmRoot: null };
  const evaluator: EvaluatorTransport = { async start() {}, send() {}, async close() {} };
  t.mock.method(console, 'error', () => {});

  // Case 1: fenced already committed in replacement journal, but crash occurred before release(exec) in orch ledger.
  const wid1 = '01RELCRASH0000000000000000';
  const exec1 = `${wid1}@1/a@1#1.1`;
  // Case 2: non-timeout fence failure ("process table unavailable") leaves quarantine-exec unfenced without fence-failed.
  const wid2 = '01NOPRUNE00000000000000000';
  const exec2 = `${wid2}@1/b@1#1.1`;

  const orch = await openJournal(orchLedger(home));
  for (const [wid, rid, exec] of [[wid1, 'r1', exec1], [wid2, 'r2', exec2]] as const) {
    await orch.append('create-intent', {
      rid, wid, origin: 'main:s1', cwd: project,
      pins: { source: 'emit("x")', args: null, agents: [], inputs: {} },
    });
    await orch.append(JT.created, { rid, wid, origin: 'main:s1' });
    await orch.append('hold', { pool: 'memory', slot: 0, exec });
  }
  await orch.close();

  await mkdir(workflowDir(home, wid1), { recursive: true });
  await writeFile(
    journalPath(home, wid1),
    framed(1, 'wf-created', { rid: 'r1', origin: 'main:s1', cwd: project, revision: 1 }) +
    framed(2, 'quarantine-exec', { call: `${wid1}@1/a@1`, exec: exec1 }) +
    framed(3, JT.done, { status: 'failed', error: 'corrupt', quarantined: true }) +
    framed(4, JT.fenced, { exec: exec1 }),
  );

  await mkdir(workflowDir(home, wid2), { recursive: true });
  await writeFile(
    journalPath(home, wid2),
    framed(1, 'wf-created', { rid: 'r2', origin: 'main:s1', cwd: project, revision: 1 }) +
    framed(2, 'quarantine-exec', { call: `${wid2}@1/b@1`, exec: exec2 }) +
    framed(3, JT.done, { status: 'failed', error: 'corrupt', quarantined: true }),
  );

  const containment: Containment = {
    spawn: async () => { throw new Error('unused'); },
    scan: async () => new Map(),
    fence: async (exec: string) => { if (exec === exec2) throw new Error('process table unavailable'); },
  } as unknown as Containment;

  const orch2 = await openJournal(orchLedger(home));
  const engine = new Engine({ home, config: {}, orch: orch2 }, createExecutor({ home, config: {}, orch: orch2 }, { containment }), { evaluator, discovery });
  await engine.recover();

  // Case 1: slot for already-fenced exec1 was released during recovery.
  const state = foldLedger(emptyLedger(), readJournalSnapshot(orchLedger(home)));
  assert.equal(holdings(state).filter(h => h.exec === exec1).length, 0, 'slot for already-fenced quarantine-exec must be released');
  assert.equal(holdings(state).filter(h => h.exec === exec2).length, 1, 'slot for unfenced exec2 stays held');

  // Case 2: prune refuses to delete wid2 while exec2 is still unfenced (even without a fence-failed entry).
  const wf2 = (engine as unknown as { store: { workflows: Map<string, unknown> } }).store.workflows.get(wid2)!;
  const reason = (engine as unknown as { unprunable(wf: unknown): string | undefined }).unprunable(wf2);
  assert.equal(reason, 'open-generation', 'unprunable must reject workflow with unfenced quarantine-exec');

  await engine.close();
  await orch2.close();
});

test('event pump emits workflow-done even if crash happened after quarantine publish with equal watermark', async t => {
  const home = await tempHome(t), project = join(home, 'project');
  await mkdir(join(project, '.pi/agents'), { recursive: true });
  await writeFile(join(project, '.pi/agents/test.md'), '---\nname: test\ndescription: Test\n---\nSynthetic.');
  const discovery = { home, agentDir: join(home, 'config'), globalNpmRoot: null };
  const evaluator: EvaluatorTransport = { async start() {}, send() {}, async close() {} };
  const wid = '01EQMARK000000000000000000';

  const orch = await openJournal(orchLedger(home));
  await orch.append('create-intent', {
    rid: 'r-eq', wid, origin: 'main:s1', cwd: project,
    pins: { source: 'emit("x")', args: null, agents: [], inputs: {} },
  });
  await orch.append(JT.created, { rid: 'r-eq', wid, origin: 'main:s1' });
  await orch.close();

  // Simulate: previous run already published the 2-entry replacement journal, then crashed before events.open() ran,
  // while events.jsonl still had watermark=2 from before corruption and NO workflow-done event.
  const openedLog = await EventLog.open(eventsLog(home));
  await openedLog.log.append([], new Map([[wid, 2], ['orch', 2]]));
  await openedLog.log.close();

  await mkdir(workflowDir(home, wid), { recursive: true });
  await writeFile(
    journalPath(home, wid),
    framed(1, 'wf-created', { rid: 'r-eq', origin: 'main:s1', cwd: project, revision: 1 }) +
    framed(2, JT.done, { status: 'failed', error: 'Journal corruption at byte 10', quarantined: true }),
  );

  const orch2 = await openJournal(orchLedger(home));
  const engine = new Engine({ home, config: {}, orch: orch2 }, createExecutor({ home, config: {}, orch: orch2 }, { containment: noopContainment() }), { evaluator, discovery });
  await engine.recover();
  await engine.close();
  await orch2.close();

  const page = readPage(eventsLog(home), 0, 100);
  const doneEvents = page?.events.filter(e => e.wid === wid && e.type === 'workflow-done') ?? [];
  assert.equal(doneEvents.length, 1, 'event pump must emit workflow-done when quarantined replacement journal matches old watermark');
  assert.equal((doneEvents[0] as { status?: string })?.status, 'failed');
});
