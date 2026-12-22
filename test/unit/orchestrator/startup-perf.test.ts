import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { frameLine, journalExpectation, openJournal, openLazyJournal } from '../../../src/kernel/journal.ts';
import { publishRequest } from '../../../src/kernel/mailbox.ts';
import { digestDir, factsDir, journalPath, orchInbox, orchLedger, pinnedDir, workflowDir } from '../../../src/paths.ts';
import { Engine } from '../../../src/orchestrator/engine.ts';
import { readSettled, readSettledIndex, settledIndexPath, settledPath, writeSettledIndex } from '../../../src/orchestrator/settled.ts';
import { settledMarksPath, statusView } from '../../../src/orchestrator/snapshot.ts';
import { Store } from '../../../src/orchestrator/store.ts';
import { JT, type Containment, type EvalToOrch, type OrchToEval, type ProcInfo, type Request, type RunBody } from '../../../src/types.ts';
import type { Ledgers } from '../../../src/orchestrator/contract.ts';
import { EvaluatorClient, type EvaluatorTransport } from '../../../src/orchestrator/evaluator-client.ts';
import { fakeExecutor } from './engine/fake.ts';

class ManualEvaluator implements EvaluatorTransport {
  messages: OrchToEval[] = [];
  receive!: (message: EvalToOrch) => void;
  async start(message: (message: EvalToOrch) => void) { this.receive = message; }
  send(message: OrchToEval) { this.messages.push(message); }
  async close() {}
  ev(wid: string) { return (this.messages.findLast(m => m.t === 'start' && m.wid === wid) as { ev: number }).ev; }
}

test('Store.recover finishes interrupted pruned removals in one pass and skips already-removed pruned history', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsa-perf-pruned-'));
  const orch = await openJournal(orchLedger(home));
  const store = new Store({ home, orch, config: {} });
  t.after(async () => { await store.close(); await orch.close(); await rm(home, { recursive: true, force: true }); });

  // Seed 20 already-removed pruned workflows plus 1 workflow with leftover artifacts in every root.
  for (let i = 0; i < 20; i++) {
    const wid = `01GONE${String(i).padStart(20, '0')}`, rid = `rid-gone-${i}`;
    await orch.append('create-intent', { rid, wid, origin: 'cli:test', cwd: home, snapshot: { path: `staging/${rid}/snapshot.json`, hash: 'h' } });
    await orch.append('pruned', { rid: `prune-gone-${i}`, wid, endedAt: 1, bytes: 1 });
  }
  const leftoverWid = '01LEFTOVER0000000000000001', leftoverRid = 'rid-leftover';
  await orch.append('create-intent', { rid: leftoverRid, wid: leftoverWid, origin: 'cli:test', cwd: home, snapshot: { path: `staging/${leftoverRid}/snapshot.json`, hash: 'h' } });
  await orch.append('pruned', { rid: 'prune-leftover', wid: leftoverWid, endedAt: 1, bytes: 1 });

  await mkdir(workflowDir(home, leftoverWid), { recursive: true });
  await writeFile(join(workflowDir(home, leftoverWid), 'journal.jsonl'), '');
  await mkdir(join(home, 'staging', leftoverRid), { recursive: true });
  await writeFile(join(home, 'staging', leftoverRid, 'snapshot.json'), '{}');
  await mkdir(digestDir(home), { recursive: true });
  await writeFile(join(digestDir(home), `${leftoverWid}.json`), '{}');
  await writeFile(join(digestDir(home), `${leftoverWid}.json.999.tmp`), '{}');
  await writeFile(join(digestDir(home), '01KEEP00000000000000000001.json'), '{}');
  await mkdir(dirname(settledPath(home, leftoverWid)), { recursive: true });
  await writeFile(settledPath(home, leftoverWid), '{}');
  await mkdir(join(factsDir(home), leftoverWid), { recursive: true });
  await writeFile(join(factsDir(home), leftoverWid, 'a@1.json'), '{}');

  const removeCalls = t.mock.method(store, 'remove');
  await store.recover();

  assert.equal(removeCalls.mock.callCount(), 0, 'batched recover avoids per-wid remove() loops');
  assert.equal(existsSync(workflowDir(home, leftoverWid)), false);
  assert.equal(existsSync(join(home, 'staging', leftoverRid)), false);
  assert.equal(existsSync(join(digestDir(home), `${leftoverWid}.json`)), false);
  assert.equal(existsSync(join(digestDir(home), `${leftoverWid}.json.999.tmp`)), false);
  assert.equal(existsSync(settledPath(home, leftoverWid)), false);
  assert.equal(existsSync(join(factsDir(home), leftoverWid)), false);
  assert.equal(existsSync(join(digestDir(home), '01KEEP00000000000000000001.json')), true, 'unrelated digest untouched');
});

test('Store.recover removes digests written by a concurrent reader before unlink, retries directory sync on next start, and isolates malformed rids', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsa-perf-pruned-edge-'));
  const orch = await openJournal(orchLedger(home));
  const store = new Store({ home, orch, config: {} });
  t.after(async () => { await store.close(); await orch.close(); await rm(home, { recursive: true, force: true }); });

  // 1. Concurrent reader publishes a digest just before workflowDir is unlinked.
  const raceWid = '01RACE00000000000000000001', raceRid = 'rid-race';
  await orch.append('create-intent', { rid: raceRid, wid: raceWid, origin: 'cli:test', cwd: home, snapshot: { path: `staging/${raceRid}/snapshot.json`, hash: 'h' } });
  await orch.append('pruned', { rid: 'prune-race', wid: raceWid, endedAt: 1, bytes: 1 });
  await mkdir(workflowDir(home, raceWid), { recursive: true });
  await writeFile(journalPath(home, raceWid), '');
  await mkdir(join(home, 'staging', raceRid), { recursive: true });

  // 2. Malformed lone-surrogate rid in one pruned workflow must not block removal of another pruned workflow.
  const badWid = '01BADRID000000000000000001', goodWid = '01GOODRID00000000000000001';
  await orch.append('create-intent', { rid: '\ud800', wid: badWid, origin: 'cli:test', cwd: home, snapshot: { path: 'staging/bad/snapshot.json', hash: 'h' } });
  await orch.append('pruned', { rid: 'prune-bad', wid: badWid, endedAt: 1, bytes: 1 });
  await orch.append('create-intent', { rid: 'rid-good', wid: goodWid, origin: 'cli:test', cwd: home, snapshot: { path: 'staging/rid-good/snapshot.json', hash: 'h' } });
  await orch.append('pruned', { rid: 'prune-good', wid: goodWid, endedAt: 1, bytes: 1 });
  await mkdir(workflowDir(home, goodWid), { recursive: true });

  const errors: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args.map(String).join(' ')); });

  const origRm = fsp.rm;
  const origOpen = fsp.open;
  const syncPaths: string[] = [];
  let failSyncOnce = true;
  t.mock.method(fsp, 'rm', async (...args: Parameters<typeof fsp.rm>) => {
    if (String(args[0]) === workflowDir(home, raceWid)) {
      // Simulate a concurrent reader publishing a digest right before the journal directory is unlinked.
      await mkdir(digestDir(home), { recursive: true });
      await writeFile(join(digestDir(home), `${raceWid}.json`), '{"race":true}');
    }
    return origRm(...args);
  });
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    const handle = await origOpen(...args);
    const p = String(args[0]);
    if (p === join(home, 'w') || p === join(home, 'staging')) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        syncPaths.push(p);
        if (failSyncOnce) throw Object.assign(new Error('EIO: simulated sync failure'), { code: 'EIO' });
        return origSync();
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { syncBuiltinESMExports(); });

  await store.recover();
  assert.equal(existsSync(workflowDir(home, raceWid)), false);
  assert.equal(existsSync(join(digestDir(home), `${raceWid}.json`)), false, 'digest published before unlink is still removed in phase 2');
  assert.equal(existsSync(workflowDir(home, goodWid)), false, 'malformed rid in one pruned workflow did not block another');
  assert.ok(errors.some(e => e.includes(badWid) && e.includes('URI malformed')), 'malformed rid error logged per-wid');
  if (process.platform !== 'win32') {
    assert.deepEqual(syncPaths, [join(home, 'w'), join(home, 'staging')]);
  }

  // Next recover retries directory sync even though no pruned files remain on disk.
  failSyncOnce = false;
  syncPaths.length = 0;
  await store.recover();
  if (process.platform !== 'win32') {
    assert.deepEqual(syncPaths, [join(home, 'w'), join(home, 'staging')], 'directory sync retried on subsequent start');
  }
});

test('settled lazy workflow recovery does not read pins.json on boot but still verifies tampered pins on ready()', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsa-perf-lazy-pins-'));
  await mkdir(join(dir, 'project/.pi/agents'), { recursive: true });
  await writeFile(join(dir, 'project/.pi/agents/test.md'), '---\nname: test\ndescription: Test agent\n---\nSynthetic.');
  const booted: { ledgers: Ledgers; engine: Engine; evaluator: ManualEvaluator }[] = [];
  t.after(async () => {
    for (const b of booted) { await b.engine.close().catch(() => {}); await b.ledgers.orch.close(); }
    await rm(dir, { recursive: true, force: true });
  });
  let sseq = 0;
  const boot = async () => {
    const prev = booted.pop();
    if (prev) { await prev.engine.close(); await prev.ledgers.orch.close(); }
    const ledgers: Ledgers = { home: dir, config: { k: { idleExitMs: 30 } }, orch: await openJournal(orchLedger(dir)) };
    const evaluator = new ManualEvaluator();
    const engine = new Engine(ledgers, fakeExecutor(ledgers, { recovered: true, forwards: true }), {
      evaluator, discovery: { home: dir, agentDir: join(dir, 'config'), globalNpmRoot: null },
    });
    const b = { ledgers, engine, evaluator }; booted.push(b);
    return b;
  };

  const a = await boot();
  await a.engine.recover();
  const rid = `r${++sseq}`;
  await publishRequest(orchInbox(dir), { rid, from: 'cli:test', to: 'orch', sseq, kind: 'run', body: { cwd: join(dir, 'project'), source: 'return 1;' } satisfies RunBody } as Request);
  await a.engine.intake();
  const wid = String(a.ledgers.orch.entries().find(e => e.type === JT.created && e.rid === rid)!.wid);
  const wf = a.engine.store.workflows.get(wid)!;
  const ev = a.evaluator.ev(wid);
  a.evaluator.receive({ t: 'call', wid, ev, pos: 0, key: 'c', spec: { agent: 'test', task: 't' } });
  for (let i = 0; i < 500 && !wf.journal.entries().some(e => e.type === JT.sealed); i++) await delay(5);
  a.evaluator.receive({ t: 'done', wid, ev, result: 1 });
  await a.engine.intake();
  assert.ok(existsSync(settledPath(dir, wid)), 'settled record exists');

  // Restart and spy on internal pinnedFiles: recovering a settled lazy workflow must not call it.
  const b = await boot();
  const internal = b.engine.store as unknown as { pinnedFiles(...args: unknown[]): Promise<unknown> };
  const pinCalls = t.mock.method(internal, 'pinnedFiles');
  await b.engine.recover();
  assert.equal(pinCalls.mock.callCount(), 0, 'settled lazy workflow skips pins.json read during boot');

  const lazy = b.engine.store.workflows.get(wid)!;
  assert.equal(lazy.journal.loaded, false);
  assert.equal(lazy.scriptPath, join(pinnedDir(dir, wid), 'script.js'));
  assert.equal(b.engine.store.verified(wid), false);
  assert.equal(lazy.pins.source, 'return 1;', 'on-demand pins getter still loads checked pins');

  // Tamper script.js and verify ready() still rejects it.
  await writeFile(lazy.scriptPath, 'return 999;');
  await assert.rejects(b.engine.store.ready(lazy), /Pinned content conflict: .*script\.js/);
});

test('statusView persists settled-marks.bin so a cold process skips reading hidden per-workflow digest files and invalidates on change', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsa-perf-marks-'));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const orch = await openJournal(orchLedger(home));
  const wids = ['01MARK00000000000000000001', '01MARK00000000000000000002', '01MARK00000000000000000003'];
  for (const wid of wids) {
    await orch.append(JT.created, { rid: `r-${wid}`, wid, origin: 'main:other' });
    const j = await openJournal(journalPath(home, wid));
    await j.append('wf-created', { rid: `r-${wid}`, origin: 'main:other', cwd: home, revision: 1, name: `n-${wid}` });
    await j.append('call', { key: 'a', gen: 1, pos: 0, spec: { agent: 'worker', task: 't' } });
    await j.append(JT.sealed, { call: `${wid}@1/a@1`, result: { key: 'a', gen: 1, ok: true, status: 'ok', output: 'ok' } });
    await j.append(JT.done, { status: 'done' });
    await j.append(JT.attention, { item: { id: `finished:${wid}`, rev: 1, kind: 'finished', wid, text: 'done' } });
    await j.append(JT.attentionResolved, { id: `finished:${wid}`, rev: 1 });
    await j.close();
  }
  await orch.close();

  const view = statusView(home, { origin: 'main:self', keep: 1 });
  assert.equal(view.workflows.length, 1);
  assert.equal(view.olderFinished, 2);
  assert.ok(existsSync(settledMarksPath(home)), 'settled-marks.bin persisted');

  // Remove the per-workflow digest files for the 2 hidden workflows; a fresh process must still classify them as
  // settled from settled-marks.bin without opening their journals or missing digest files.
  await rm(join(digestDir(home), `${wids[0]}.json`));
  await rm(join(digestDir(home), `${wids[1]}.json`));
  const script = `
    import { statusView } from ${JSON.stringify(new URL('../../../src/orchestrator/snapshot.ts', import.meta.url).href)};
    const v = statusView(${JSON.stringify(home)}, { origin: 'main:self', keep: 1 });
    console.log(JSON.stringify({ shown: v.workflows.map(w => w.wid), olderFinished: v.olderFinished }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.deepEqual(out, { shown: [wids[2]], olderFinished: 2 });
  assert.equal(existsSync(join(digestDir(home), `${wids[0]}.json`)), false, 'hidden settled journal was never re-folded');

  // Appending to a hidden workflow's journal changes its size and invalidates its cached mark immediately.
  const j0 = await openJournal(journalPath(home, wids[0]!));
  await j0.append('generation', { rid: 'fu', key: 'a', gen: 2, from: `${wids[0]}@1/a@1`, revision: 1, spec: { agent: 'worker', task: 'more' } });
  await j0.close();
  const out2 = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.deepEqual(out2.shown, [wids[2], wids[0]].sort().reverse());
  assert.equal(out2.olderFinished, 1, 'reopened workflow is no longer hidden as settled');

  // Corrupting settled-marks.bin falls back cleanly without throwing.
  await writeFile(settledMarksPath(home), 'corrupt-binary-cache');
  const out3 = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.equal(out3.olderFinished, 1);
  assert.ok((await readFile(settledMarksPath(home))).length > 20, 'rebuilt after corruption');
});

test('EvaluatorClient.retire fences only unfenced eval-host entries with their tracked processes in O(N)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsa-eval-retire-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Seed 2,000 historical fenced eval-hosts plus 2 unfenced hosts (one with tracked processes, one without).
  const lines: string[] = [];
  let seq = 0;
  const now = Date.now();
  const push = (type: string, fields: Record<string, unknown>) => {
    lines.push(frameLine(JSON.stringify({ ...fields, seq: ++seq, ts: now, type })));
  };
  for (let i = 0; i < 2000; i++) {
    const exec = `eval:hist-${i}`;
    push('eval-host', { exec });
    push('eval-tracked', { exec, process: { pid: 1000 + i, ppid: 1, start: '10', tag: exec } });
    push('eval-fenced', { exec });
  }
  const procA: ProcInfo = { pid: 9001, ppid: 1, start: '99', tag: 'eval:open-a' };
  const procB: ProcInfo = { pid: 9002, ppid: 1, start: '100', tag: 'eval:open-a' };
  push('eval-host', { exec: 'eval:open-a' });
  push('eval-tracked', { exec: 'eval:open-a', process: procA });
  push('eval-tracked', { exec: 'eval:open-a', process: procB });
  push('eval-host', { exec: 'eval:open-b' });
  await writeFile(orchLedger(dir), lines.join(''));

  const orch = await openJournal(orchLedger(dir));
  t.after(() => orch.close());
  const fencedCalls: Array<{ exec: string; known: ProcInfo[] }> = [];
  const containment: Containment = {
    async spawn() { throw new Error('unused'); },
    async scan() { return new Map(); },
    async fence(exec, known) { fencedCalls.push({ exec, known: [...known] }); },
  };
  const client = new EvaluatorClient({ home: dir, config: {}, orch }, { containment });
  const t0 = performance.now();
  await client.close();
  const elapsedMs = performance.now() - t0;

  assert.deepEqual(fencedCalls, [
    { exec: 'eval:open-a', known: [procA, procB] },
    { exec: 'eval:open-b', known: [] },
  ]);
  const newlyFenced = orch.entries().slice(seq).filter(e => e.type === 'eval-fenced').map(e => e.exec);
  assert.deepEqual(newlyFenced, ['eval:open-a', 'eval:open-b']);
  assert.ok(elapsedMs < 2000, `retire should be O(N), took ${elapsedMs.toFixed(1)}ms`);
});

test('Store.recover uses consolidated cache/settled/index.bin, falls back to fresher per-wid JSON or corruption, and drops pruned wids', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsa-settled-index-'));
  const cwd = join(dir, 'project');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const boot = async () => {
    const orch = await openJournal(orchLedger(dir));
    const ledgers: Ledgers = { home: dir, config: { k: { idleExitMs: 5000 } }, orch };
    const ev = new ManualEvaluator();
    const engine = new Engine(ledgers, fakeExecutor(ledgers, { recovered: true, forwards: true }), {
      evaluator: ev,
      discovery: { home: dir, agentDir: join(dir, 'config'), globalNpmRoot: null },
    });
    await engine.recover();
    return { orch, ev, engine, close: async () => { await engine.close(); await orch.close(); } };
  };

  const makeFinished = async (h: Awaited<ReturnType<typeof boot>>, rid: string) => {
    const req: Request<RunBody> = { rid, from: 'cli:t', to: 'orch', sseq: Number(rid.slice(1)), kind: 'run', body: { source: 'emit(1);', cwd } };
    await publishRequest(orchInbox(dir), req);
    await h.engine.intake();
    const wid = String(h.orch.entries().find(e => e.type === JT.created && e.rid === rid)!.wid);
    const evNum = Number(h.ev.messages.findLast(m => m.t === 'start' && m.wid === wid)!.ev);
    h.ev.receive({ t: 'done', wid, ev: evNum, result: 1 });
    for (let i = 0; i < 200 && !existsSync(settledPath(dir, wid)); i++) await delay(5);
    assert.ok(existsSync(settledPath(dir, wid)), `settled record written for ${wid}`);
    return wid;
  };

  const h1 = await boot();
  const w1 = await makeFinished(h1, 'r1');
  const w2 = await makeFinished(h1, 'r2');
  await h1.close();

  assert.ok(existsSync(settledIndexPath(dir)), 'consolidated settled/index.bin written on close');
  assert.deepEqual([...readSettledIndex(dir).records.keys()].sort(), [w1, w2].sort());

  // Boot 2: remove per-workflow settled JSON files; index.bin alone opens both workflows lazily.
  const savedW1Json = await readFile(settledPath(dir, w1), 'utf8');
  const savedW2Json = await readFile(settledPath(dir, w2), 'utf8');
  await rm(settledPath(dir, w1), { force: true });
  await rm(settledPath(dir, w2), { force: true });
  const h2 = await boot();
  assert.equal(h2.engine.store.workflows.get(w1)!.journal.loaded, false, 'w1 opened lazily from settled/index.bin');
  assert.equal(h2.engine.store.workflows.get(w2)!.journal.loaded, false, 'w2 opened lazily from settled/index.bin');
  await h2.close();

  // Boot 3: corrupt index.bin with per-workflow JSON restored -> falls back to per-workflow JSON and rebuilds index.bin.
  await writeFile(settledPath(dir, w1), savedW1Json);
  await writeFile(settledPath(dir, w2), savedW2Json);
  await writeFile(settledIndexPath(dir), 'corrupt-index-bytes');
  const h3 = await boot();
  assert.equal(h3.engine.store.workflows.get(w1)!.journal.loaded, false, 'w1 fell back to per-workflow settled JSON');
  assert.equal(h3.engine.store.workflows.get(w2)!.journal.loaded, false, 'w2 fell back to per-workflow settled JSON');
  assert.equal(readSettledIndex(dir).loaded, true, 'index.bin rebuilt at end of recover()');
  await h3.close();

  // Boot 4: stale index.bin entry for w1 (old tail) + valid per-workflow JSON -> falls back to fresher per-workflow JSON!
  const stale = new Map(readSettledIndex(dir).records);
  const w1Rec = stale.get(w1)!;
  stale.set(w1, { ...w1Rec, journal: { ...w1Rec.journal, tail: '00000000' } });
  writeSettledIndex(dir, stale);
  const h4 = await boot();
  assert.equal(h4.engine.store.workflows.get(w1)!.journal.loaded, false, 'stale index entry fell back to fresher per-wid JSON');
  assert.equal(readSettledIndex(dir).records.get(w1)!.journal.tail, readSettled(dir, w1)!.journal.tail, 'index.bin refreshed with fresher record');

  // Prune w1 -> index.bin drops w1 on close.
  const pruneReq: Request = { rid: 'r3', from: 'cli:t', to: 'orch', sseq: 3, kind: 'prune', body: { wid: w1 } };
  await publishRequest(orchInbox(dir), pruneReq);
  await h4.engine.intake();
  await h4.close();
  assert.deepEqual([...readSettledIndex(dir).records.keys()], [w2], 'pruned workflow removed from settled/index.bin');
});

test('openLazyJournal single-read async verification handles 1-line journals and rejects corrupted pre-tail newline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsa-lazy-single-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1-line journal (size === tailLength, extra === 0)
  const p1 = join(dir, 'one.jsonl');
  const j1 = await openJournal(p1);
  await j1.append('wf-created', { rid: 'r1' });
  const exp1 = journalExpectation(j1)!;
  await j1.close();
  assert.equal(exp1.size, exp1.tailLength);
  const lazy1 = await openLazyJournal(p1, exp1);
  assert.ok(lazy1, '1-line journal opens lazily');
  await lazy1.close();

  // Multi-line journal: corrupt the byte immediately preceding the tail (replacing '\n' with ' ') while keeping tail CRC identical.
  const p2 = join(dir, 'two.jsonl');
  const j2 = await openJournal(p2);
  await j2.append('wf-created', { rid: 'r1' });
  await j2.append(JT.done, { status: 'done' });
  const exp2 = journalExpectation(j2)!;
  await j2.close();
  assert.ok(exp2.size > exp2.tailLength);
  const lazy2 = await openLazyJournal(p2, exp2);
  assert.ok(lazy2, 'valid multi-line journal opens lazily');
  await lazy2.close();

  const raw = Buffer.from(await readFile(p2));
  const beforePos = exp2.size - exp2.tailLength - 1;
  assert.equal(raw[beforePos], 10);
  raw[beforePos] = 32; // space instead of newline, preserving exact file size & tail bytes
  await writeFile(p2, raw);
  const lazy2Bad = await openLazyJournal(p2, exp2);
  assert.equal(lazy2Bad, undefined, 'corrupted pre-tail byte rejects lazy open');
});

test('Store.recover falls back to serial lazy verification on EMFILE without degrading to eager open, and drop detaches onAppend', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsa-emfile-recover-'));
  const cwd = join(dir, 'project');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const boot = async () => {
    const orch = await openJournal(orchLedger(dir));
    const ledgers: Ledgers = { home: dir, config: { k: { idleExitMs: 5000 } }, orch };
    const ev = new ManualEvaluator();
    const engine = new Engine(ledgers, fakeExecutor(ledgers, { recovered: true, forwards: true }), {
      evaluator: ev,
      discovery: { home: dir, agentDir: join(dir, 'config'), globalNpmRoot: null },
    });
    await engine.recover();
    return { orch, ev, engine, close: async () => { await engine.close(); await orch.close(); } };
  };

  const count = 40;
  const wids: string[] = [];
  const h1 = await boot();
  for (let i = 1; i <= count; i++) {
    const rid = `r${i}`;
    await publishRequest(orchInbox(dir), { rid, from: 'cli:t', to: 'orch', sseq: i, kind: 'run', body: { source: 'emit(1);', cwd } } satisfies Request<RunBody>);
  }
  await h1.engine.intake();
  for (let i = 1; i <= count; i++) {
    const wid = String(h1.orch.entries().find(e => e.type === JT.created && e.rid === `r${i}`)!.wid);
    wids.push(wid);
    const evNum = Number(h1.ev.messages.findLast(m => m.t === 'start' && m.wid === wid)!.ev);
    h1.ev.receive({ t: 'done', wid, ev: evNum, result: 1 });
  }
  await h1.engine.intake();
  for (const wid of wids) {
    for (let i = 0; i < 200 && !existsSync(settledPath(dir, wid)); i++) await delay(5);
    assert.ok(existsSync(settledPath(dir, wid)));
  }
  await h1.close();

  // Simulate tight RLIMIT_NOFILE: reject concurrent fsp.open calls beyond 4 in-flight descriptors with EMFILE.
  const realOpen = fsp.open;
  let inFlight = 0;
  let emfileHits = 0;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    if (inFlight >= 4) {
      emfileHits++;
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    }
    inFlight++;
    try {
      const fh = await realOpen(...args);
      const origClose = fh.close.bind(fh);
      let closed = false;
      fh.close = async () => {
        if (!closed) { closed = true; inFlight--; }
        return origClose();
      };
      return fh;
    } catch (error) {
      inFlight--;
      throw error;
    }
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const orch2 = await openJournal(orchLedger(dir));
  const store2 = new Store({ home: dir, config: {}, orch: orch2 });
  await store2.recover();
  assert.ok(emfileHits > 0, 'concurrent verification hit simulated EMFILE cap');
  assert.equal(store2.workflows.size, count);
  for (const wid of wids) {
    assert.equal(store2.workflows.get(wid)!.journal.loaded, false, `${wid} still opens lazily after EMFILE serial fallback`);
  }

  // N1: drop() detaches journal.onAppend so an externally retained handle cannot pin a dropped Workflow.
  const droppedWid = wids[0]!;
  const droppedJournal = store2.workflows.get(droppedWid)!.journal;
  assert.equal(typeof droppedJournal.onAppend, 'function');
  await store2.drop(droppedWid);
  assert.equal(droppedJournal.onAppend, undefined, 'drop() detaches journal.onAppend');
  await store2.close();
  await orch2.close();
});
