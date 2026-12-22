import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openJournal } from '../../../src/kernel/journal.ts';
import { publishRequest } from '../../../src/kernel/mailbox.ts';
import { digestDir, factsDir, journalPath, orchInbox, orchLedger, pinnedDir, workflowDir } from '../../../src/paths.ts';
import { Engine } from '../../../src/orchestrator/engine.ts';
import { settledPath } from '../../../src/orchestrator/settled.ts';
import { settledMarksPath, statusView } from '../../../src/orchestrator/snapshot.ts';
import { Store } from '../../../src/orchestrator/store.ts';
import { JT, type EvalToOrch, type OrchToEval, type Request, type RunBody } from '../../../src/types.ts';
import type { Ledgers } from '../../../src/orchestrator/contract.ts';
import type { EvaluatorTransport } from '../../../src/orchestrator/evaluator-client.ts';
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
  await mkdir(join(home, 'cache', 'settled'), { recursive: true });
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
