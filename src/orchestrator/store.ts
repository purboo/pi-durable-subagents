// Private orch entries: create-intent {rid,wid,origin,cwd,name?,snapshot:{path,hash}}
// and revise-intent {rid,wid,revision,snapshot} reference staging/<rid>/snapshot.json.
// The snapshot binds the request hash and pins (or error) before admission; never embed
// input bytes in the ledger. Workflow wf-created {rid,origin,cwd,name?,revision} and
// revised {rid,revision,snapshot} commit publications; old pins remain immutable.
// pruned {rid,wid,endedAt,bytes} (written by the engine) is decisive: the wid is gone, its create-intent and
// created entries stay for identity (A1), and recovery finishes removing w/<wid> and its staging dirs.
import { lstat, open, readdir, readFile, stat, rm } from 'node:fs/promises';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join, relative } from 'node:path';
import { discoverAgents, type AgentDefinition, type DiscoveryOptions } from '../compat/agents.ts';
import { parseFrontmatter } from '../compat/frontmatter.ts';
import { compileFanout } from '../compat/fanout.ts';
import { contentHash, ulid } from '../kernel/ids.ts';
import { forgetJournalSnapshot, frameLine, JournalCorrupt, openJournal, openLazyJournal, syncDirectory } from '../kernel/journal.ts';
import { emptyLedger, foldLedger, holdings } from './ledger.ts';
import { readSettled, readSettledAsync, readSettledIndex, settledPath, writeSettledIndex, type SettledFacts, type SettledRecord } from './settled.ts';
import { publishFile } from '../kernel/mailbox.ts';
import { replacePath } from '../kernel/fsx.ts';
import { cacheDir, digestDir, factsDir, journalPath, pinnedDir, workflowDir } from '../paths.ts';
import { JT, type Entry, type JournalHandle, type Request, type RunBody, type ReviseBody } from '../types.ts';
import type { Ledgers } from './contract.ts';
import { pinOrigin } from './origin.ts';
import { captureOf, factsOf } from './exact.ts';
import type { CaptureFacts } from '../agent/exact/capture.ts';

export interface Pins {
  source: string; args: unknown; agents: AgentDefinition[]; inputs: Record<string, string>;
  inputSources?: Record<string, string>; origin?: string; usageBudget?: RunBody['usageBudget']; maxCalls?: number;
  /** EX2: the pinned capture of the origin session (the whole capture JSON, payload included) and its facts. */
  exact?: string; exactFacts?: CaptureFacts;
}
/** `pins` in memory carry neither the origin branch nor input bytes (both can be tens of MB per workflow); they are read
 *  from the published files: `originPath` (pinned origin.jsonl, when the run has an origin) and `inputs`. */
export interface Workflow { wid: string; revision: number; origin: string; cwd: string; journal: JournalHandle; pins: Pins; scriptPath: string; inputs: Record<string, string>; originPath?: string;
  /** EX2: the published copy of the pinned capture (the exact child splices it). */
  exactPath?: string;
  /** The settled record it was opened from (settled.ts): consult it only while its journal is not loaded. */
  settled?: SettledFacts;
  /** Pinned wake routing, copied only for runs that explicitly request it. */
  wake?: { rid: string; to: string; caller: string } }
type SnapshotRef = { path: string; hash: string };
/** pinned/<rN>/pins.json: the in-memory pins of a published revision, valid for the snapshot hash it names. */
type PinRecord = { snapshot: string; digest: string; pins: Pins; inputs: Record<string, string>; origin: boolean; exact: boolean; files: Record<string, string> };
type PinnedFiles = Pick<Workflow, 'pins' | 'scriptPath' | 'inputs' | 'originPath' | 'exactPath'>;
/** The same record checks for asynchronous verification and a synchronous released-pins reload. */
function pinRecordFiles(dir: string, hash: string, record: PinRecord, verify: boolean): PinnedFiles | undefined {
  const { digest, ...body } = record;
  if (body.snapshot !== hash || typeof digest !== 'string' || (verify && contentHash(body) !== digest)) return undefined;
  if (!body.pins || typeof body.pins !== 'object' || !body.inputs || typeof body.inputs !== 'object' || !body.files || typeof body.files !== 'object') return undefined;
  const names = publishedFiles(Object.values(body.inputs).map(String), body.origin === true, body.exact === true);
  if (names.length !== Object.keys(body.files).length || names.some(name => !Object.hasOwn(body.files, name))) return undefined;
  return { pins: body.pins, scriptPath: join(dir, 'script.js'), inputs: Object.fromEntries(Object.entries(body.inputs).map(([name, file]) => [name, join(dir, String(file))])),
    originPath: body.origin === true ? join(dir, 'origin.jsonl') : undefined, exactPath: body.exact === true ? join(dir, 'exact.json') : undefined };
}
/** Every file publishPins writes for one revision, relative to its directory (inputs given relative too). */
function publishedFiles(inputs: string[], origin: boolean, exact = false): string[] {
  return [...new Set(['script.js', 'args.json', 'agents.json', 'inputs.json', ...inputs, ...(origin ? ['origin.jsonl'] : []), ...(exact ? ['exact.json'] : [])])];
}
/** sha256 of a file, streamed. */
async function fileHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
/** Replace `name` in `dir` atomically and durably (a cache record: last writer wins). */
async function replaceFile(dir: string, name: string, text: string): Promise<void> {
  const temp = join(dir, `.${ulid()}.tmp`), file = await open(temp, 'wx', 0o600);
  try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
  try { await replacePath(temp, join(dir, name)); } catch (error) { await rm(temp, { force: true }); throw error; }
  await syncDirectory(dir);
}
type Snapshot = { hash: string; pins?: Pins; error?: string; warnings?: string[] };

// E3: errors of the machine rather than of the request; only these propagate, so the next intake retries the request.
// Every other staging error (validation, missing input, ENAMETOOLONG, EACCES, ...) is deterministic: failure.json.
// Conditions that clear without changing the request: retry at the next intake. Everything else is deterministic.
const TRANSIENT = /^(EIO|ENOSPC|EDQUOT|EROFS|EMFILE|ENFILE|EAGAIN|EBUSY|EINTR)$/;
/** E3: Whether a staging error is a transient machine error. */
const transient = (error: unknown) => TRANSIENT.test(String((error as NodeJS.ErrnoException)?.code ?? ''));
const MAX_INPUT_NAME = 200;

/** E3: The agent name a file with a diagnostic defines: its frontmatter name (and package-qualified name), or, when the
 *  frontmatter names nothing (unparseable or unreadable), its file name without the extension. */
function diagnosticNames(sourcePath: string): string[] {
  try {
    const { frontmatter: f } = parseFrontmatter(readFileSync(sourcePath, 'utf8'));
    if (f.name) return [f.name, ...(f.package ? [`${f.package.trim().toLowerCase()}.${f.name}`] : [])];
  } catch { /* An unreadable file is named by its file name only. */ }
  return [basename(sourcePath, extname(sourcePath))];
}
/** E3, P11: Every string a run could use as an agent name: pinned agents, quoted source literals, strings in args. */
function usableNames(source: string, args: unknown, agents: AgentDefinition[]): (name: string) => boolean {
  const strings = new Set(agents.map(a => a.name));
  const walk = (value: unknown): void => {
    if (typeof value === 'string') strings.add(value);
    else if (value && typeof value === 'object') for (const v of Object.values(value)) walk(v);
  };
  walk(args);
  return name => strings.has(name) || ['"', "'", '`'].some(q => source.includes(`${q}${name}${q}`));
}

/** The specs of a fanout run (a single call, a task list or a chain); undefined for a script run. */
function runSpecs(body: RunBody): ({ context?: string; model?: unknown } | undefined)[] | undefined {
  if (body.call !== undefined) return [body.call];
  if (body.tasks !== undefined) return body.tasks;
  if (body.chain !== undefined) return body.chain;
  return undefined;
}

/** P11, A5, E3: Capture immutable admission inputs before publishing any workflow files. Agent diagnostics reject the
 *  run only for names the run could use (see usableNames); the others are appended to `warnings`. */
export async function prepareRun(body: RunBody, discovery?: DiscoveryOptions, warnings: string[] = [], home?: string): Promise<Pins> {
  if (!body || typeof body.cwd !== 'string' || [body.workflow, body.source, body.tasks, body.chain, body.call].filter(x => x !== undefined).length !== 1) throw new Error('invalid-run');
  if (body.maxCalls !== undefined && (!Number.isSafeInteger(body.maxCalls) || body.maxCalls < 0)) throw new Error('invalid-maxCalls');
  if (body.usageBudget && Object.values(body.usageBudget).some(n => !Number.isFinite(n) || n < 0)) throw new Error('invalid-usageBudget');
  const source = body.source ?? (body.workflow ? await readFile(body.workflow, 'utf8') : compileFanout(body.tasks ? { tasks: body.tasks } : body.chain ? { chain: body.chain } : { tasks: [body.call!] }).source);
  const inputs: Record<string, string> = Object.create(null);
  for (const [name, file] of Object.entries(body.inputs ?? {})) {
    const encoded = encodeURIComponent(name);
    if (!encoded || encoded === '.' || encoded === '..' || encoded.length > MAX_INPUT_NAME) throw new Error(`invalid-input-name: ${name.slice(0, 40)}`);
    inputs[name] = (await readFile(file)).toString('base64');
  }
  const found = discoverAgents(body.cwd, discovery), blocking: string[] = [];
  const usable = usableNames(source, body.args, found.agents);
  for (const d of found.diagnostics) {
    const text = `${d.sourcePath}: ${d.error}`;
    if (!diagnosticNames(d.sourcePath).some(usable)) { warnings.push(text); continue; }
    const code = /\b(EIO|ENOSPC|EMFILE|ENFILE|EAGAIN|EBUSY|EINTR)\b/.exec(d.error)?.[1];
    if (code) throw Object.assign(new Error(text), { code });
    blocking.push(text);
  }
  if (blocking.length) throw new Error(blocking.join('\n'));
  // P33: only a run that can ask for context "fork" pins the origin branch (tens of MB for a long session); a call of
  // any other run that asks for it anyway fails with "fork requested but the run has no origin session".
  // EX2: a run that can ask for context "exact" pins the origin branch as well (a rebuilt exact call runs as a fork)
  // and the capture of its origin session (the bytes the child splices).
  const wantsFork = usableNames(source, body.args, [])('fork');
  // EX2: the exact context of a fanout run is read from its specs, not from a token in its source: a task that happens
  // to name the word is not an exact call. A script run (its specs are built at run time) is read from its source.
  const specs = runSpecs(body);
  const wantsExact = specs ? specs.some(spec => spec?.context === 'exact') : usableNames(source, body.args, [])('exact');
  // EX2: an exact call runs on the origin's model: a call that names one is refused at admission.
  for (const spec of specs ?? []) {
    if (spec?.context === 'exact' && spec.model !== undefined) throw new Error('context "exact" runs on the origin model; remove model');
  }
  const capture = wantsExact && home ? await captureOf(home, body.origin?.sessionId) : undefined;
  // EX2: the exact context needs an origin: the capture comes from its session, and a rebuilt exact call forks it.
  if (wantsExact && !body.origin?.sessionId) throw new Error('context "exact" needs an origin session: run it from a pi session, or give --origin-session <pi session id>');
  return { source, args: body.args ?? null, agents: found.agents, inputs, inputSources: body.inputs ?? {},
    ...(body.origin?.sessionFile && (wantsFork || wantsExact) ? { origin: await pinOrigin(body.origin) } : {}),
    ...(capture ? { exact: JSON.stringify(capture), exactFacts: factsOf(capture).facts } : {}),
    ...(body.usageBudget ? { usageBudget: body.usageBudget } : {}), ...(body.maxCalls !== undefined ? { maxCalls: body.maxCalls } : {}) };
}

/** A1, A5: Reduce only the current revision, retaining all history for seals and allocation. */
const revisions = new WeakMap<readonly Entry[], readonly Entry[]>();
const terminals = new WeakMap<readonly Entry[], Entry | undefined>();
export function revisionEntries(wf: Workflow): readonly Entry[] {
  const entries = wf.journal.entries();
  let view = revisions.get(entries);
  if (!view) { const start = entries.findLastIndex(e => e.type === 'revised'); view = start < 0 ? entries : entries.slice(start); revisions.set(entries, view); }
  return view;
}

/** A1, A5: A resume supersedes a terminal observation without deleting history. */
export function terminalEntry(entries: readonly Entry[]): Entry | undefined {
  if (terminals.has(entries)) return terminals.get(entries);
  const last = entries.findLast(e => e.type === JT.done || (e.type === 'resumed' && !e.call) || e.type === 'revised');
  const terminal = last?.type === JT.done ? last : undefined;
  terminals.set(entries, terminal);
  return terminal;
}

/** Housekeeping: bytes under a path (files counted once by lstat; a missing path is 0). */
export async function diskUsage(path: string): Promise<number> {
  let info;
  try { info = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  if (!info.isDirectory()) return info.size;
  let total = info.size;
  const names = await readdir(path).catch(error => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  for (const name of names) total += await diskUsage(join(path, name));
  return total;
}

/** A1, P11: Own shared workflow handles and reconcile create intents after a crash. */
export class Store {
  readonly workflows = new Map<string, Workflow>();
  /** Workflows whose journal was quarantined during this recovery (event pump resets their watermark). */
  readonly quarantined = new Set<string>();
  /** Called after each append to a workflow journal (the event pump derives from it). */
  appended?: (wid: string) => void;
  private ledgers: Ledgers;
  /** Terminal workflows awaiting file verification; reuse their immutable revision intent instead of a wrapper. */
  private unverified = new Map<string, Entry>();
  /** Current settled record per live/lazy workflow, used to persist cache/settled/index.bin without re-reading disk. */
  private settledRecords = new WeakMap<Workflow, SettledRecord>();
  private settledIndexDirty = false;
  private verifying = new Map<string, Promise<void>>();
  /** A request can verify pins and then be refused before live work starts. Release those pins after the request. */
  private pinRest = new Map<string, ReturnType<typeof setTimeout>>();
  /** Share one accessor pair per store, so released history carries no per-workflow getter/setter closures. */
  private readonly pinAccessors = (() => {
    const store = this;
    return { enumerable: true, configurable: true,
      get(this: Workflow): Pins { const pins = store.releasedPins(this); this.pins = pins; store.restPins(this); return pins; },
      set(this: Workflow, pins: Pins) { Object.defineProperty(this, 'pins', { value: pins, enumerable: true, configurable: true, writable: true }); } };
  })();
  private restPins(wf: Workflow): void {
    if (wf.journal.closed || !wf.journal.resting || !Object.hasOwn(Object.getOwnPropertyDescriptor(wf, 'pins') ?? {}, 'value')) return;
    clearTimeout(this.pinRest.get(wf.wid));
    const revision = wf.revision;
    const timer = setTimeout(() => {
      this.pinRest.delete(wf.wid);
      if (this.workflows.get(wf.wid) === wf && wf.revision === revision && wf.journal.resting && !wf.journal.closed && !this.verifying.has(wf.wid)) this.releasePins(wf);
    }, 1000);
    timer.unref(); this.pinRest.set(wf.wid, timer);
  }
  /** What the store looks up in the orchestrator ledger, folded over appended entries only (first entry wins, as find). */
  private ix = { seen: 0, pruned: new Set<string>(), created: new Set<string>(), createIntents: [] as Entry[], createByRid: new Map<string, Entry>(),
    createByWid: new Map<string, Entry>(), reviseByRid: new Map<string, Entry>(), rids: new Map<string, string[]>() };
  constructor(ledgers: Ledgers) { this.ledgers = ledgers; }
  private index() {
    const ix = this.ix, entries = this.ledgers.orch.committed?.() ?? this.ledgers.orch.entries();
    while (ix.seen < entries.length) {
      const e = entries[ix.seen++]!;
      if (e.type === 'pruned') ix.pruned.add(String(e.wid));
      else if (e.type === JT.created) ix.created.add(String(e.rid));
      else if (e.type === 'create-intent' || e.type === 'revise-intent') {
        const byRid = e.type === 'create-intent' ? ix.createByRid : ix.reviseByRid, rid = String(e.rid), wid = String(e.wid);
        if (e.type === 'create-intent') { ix.createIntents.push(e); if (!ix.createByWid.has(wid)) ix.createByWid.set(wid, e); }
        if (!byRid.has(rid)) byRid.set(rid, e);
        const rids = ix.rids.get(wid); if (rids) rids.push(rid); else ix.rids.set(wid, [rid]);
      }
    }
    return ix;
  }
  private stagePath(rid: string) {
    if (!rid || rid === '.' || rid === '..') throw new Error('Invalid staging identity');
    return join(this.ledgers.home, 'staging', encodeURIComponent(rid));
  }
  /** P11, P14: Pin both run and revision inputs before admission, including failures. */
  async stage(req: Request<RunBody | ReviseBody>, discovery?: DiscoveryOptions): Promise<void> {
    const dir = this.stagePath(req.rid);
    let exists = true;
    try { await stat(join(dir, 'snapshot.json')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false;
      else if (transient(error)) throw error;
      else return; // Unstageable request (e.g. ENAMETOOLONG): staged() rejects it.
    }
    if (!exists) {
      let snapshot: Snapshot;
      const warnings: string[] = [];
      try {
        let body: RunBody;
        if (req.kind === 'revise') {
          const change = req.body as ReviseBody, wf = this.workflows.get(change?.wid);
          if (!wf) throw new Error('unknown-workflow');
          await this.ready(wf);
          body = { cwd: wf.cwd, ...(change.workflow !== undefined ? { workflow: change.workflow } : { source: change.source ?? wf.pins.source }),
            args: Object.hasOwn(change, 'args') ? change.args : wf.pins.args, inputs: wf.pins.inputSources,
            usageBudget: wf.pins.usageBudget, maxCalls: wf.pins.maxCalls };
          if (change.workflow !== undefined && change.source !== undefined) throw new Error('invalid-revise');
        } else body = req.body as RunBody;
        snapshot = { hash: contentHash(req), pins: await prepareRun({ ...body, maxCalls: body.maxCalls ?? this.ledgers.config.k?.spawnBudget ?? 300 }, discovery, warnings, this.ledgers.home),
          ...(warnings.length ? { warnings } : {}) };
        if (req.kind === 'revise') {
          const prior = this.workflows.get((req.body as ReviseBody).wid)?.originPath;
          snapshot.pins!.origin = prior === undefined ? undefined : await readFile(prior, 'utf8');
        }
      } catch (error) {
        if (transient(error)) throw error;
        snapshot = { hash: contentHash(req), error: String(error) };
      }
      try { await publishFile(dir, 'snapshot.json', JSON.stringify(snapshot)); await syncDirectory(join(this.ledgers.home, 'staging')); }
      catch (error) { if (transient(error)) throw error; return; } // Unstageable request: staged() rejects it.
    }
    try {
      const pins = await this.staged(req);
      for (const [name, bytes] of Object.entries({ 'script.js': pins.source, 'args.json': JSON.stringify(pins.args), 'agents.json': JSON.stringify(pins.agents) })) {
        if (await publishFile(dir, name, bytes) === 'conflict') throw new Error(`Staging conflict: ${name}`);
      }
      for (const [name, bytes] of Object.entries(pins.inputs)) {
        const file = encodeURIComponent(name);
        if (!file || file === '.' || file === '..' || file.length > MAX_INPUT_NAME) throw new Error('Invalid input name');
        if (await publishFile(join(dir, 'inputs'), file, Buffer.from(bytes, 'base64')) === 'conflict') throw new Error(`Staging input conflict: ${name}`);
      }
      await syncDirectory(dir);
    } catch (error) {
      if (transient(error)) throw error;
      await publishFile(dir, 'failure.json', JSON.stringify({ error: String(error) }));
    }
  }
  /** P11: Resolve admission only from the durable staging snapshot. */
  async staged(req: Request<RunBody | ReviseBody>): Promise<Pins> {
    const dir = this.stagePath(req.rid);
    const failure = await readFile(join(dir, 'failure.json'), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (failure) throw new Error(JSON.parse(failure).error);
    const snapshot = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8')) as Snapshot;
    if (snapshot.hash !== contentHash(req)) throw new Error('Staging identity conflict');
    if (!snapshot.pins) throw new Error(snapshot.error ?? 'Incomplete staging');
    return snapshot.pins;
  }
  private async reference(rid: string): Promise<SnapshotRef> {
    const path = join(this.stagePath(rid), 'snapshot.json');
    return { path: relative(this.ledgers.home, path), hash: contentHash(JSON.parse(await readFile(path, 'utf8'))) };
  }
  private async pinned(intent: Entry): Promise<Pins> {
    if (intent.pins) return intent.pins as Pins; // Read compatibility with the integrated baseline.
    const ref = intent.snapshot as SnapshotRef;
    const snapshot = JSON.parse(await readFile(join(this.ledgers.home, ref.path), 'utf8')) as Snapshot;
    if (contentHash(snapshot) !== ref.hash || !snapshot.pins) throw new Error('Staged snapshot hash mismatch');
    return snapshot.pins;
  }
  /** P3, P6: Remove staging only after a durable rejection or withdrawal without a committed intent. */
  async discardStage(rid: string): Promise<void> {
    const ix = this.index();
    if (ix.createByRid.has(rid) || ix.reviseByRid.has(rid)) return;
    await rm(this.stagePath(rid), { recursive: true, force: true });
    await syncDirectory(join(this.ledgers.home, 'staging')).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  /** A5: Fix the workflow identity and snapshot reference before filesystem effects. */
  async create(req: Request<RunBody>): Promise<Workflow> {
    let intent = this.index().createByRid.get(req.rid);
    intent ??= await this.ledgers.orch.append('create-intent', { rid: req.rid, wid: ulid(), origin: req.from, cwd: req.body.cwd,
      ...(req.body.name !== undefined ? { name: req.body.name } : {}), ...(req.body.wake ? { wake: { rid: req.rid, to: req.body.wake.to, caller: req.body.caller } } : {}), snapshot: await this.reference(req.rid) });
    return this.materialize(intent);
  }
  /** P14, A5: Bind the next revision before retiring any old authority. */
  async revisionIntent(req: Request<ReviseBody>, wf: Workflow): Promise<Entry> {
    return this.index().reviseByRid.get(req.rid) ??
      await this.ledgers.orch.append('revise-intent', { rid: req.rid, wid: wf.wid, revision: wf.revision + 1, snapshot: await this.reference(req.rid) });
  }
  private async publishPins(wid: string, revision: number, pins: Pins) {
    const root = pinnedDir(this.ledgers.home, wid), dir = revision === 1 ? root : join(root, `r${revision}`);
    const publish = async (directory: string, name: string, bytes: string | Buffer) => {
      // Already published (a restart): compare without writing and syncing another copy.
      const existing = await readFile(join(directory, name)).catch(() => undefined);
      if (existing?.equals(typeof bytes === 'string' ? Buffer.from(bytes) : bytes)) return;
      if (await publishFile(directory, name, bytes) === 'conflict') throw new Error(`Pinned content conflict: ${directory}/${name}`);
    };
    if (pins.origin !== undefined) await publish(dir, 'origin.jsonl', pins.origin);
    if (pins.exact !== undefined) await publish(dir, 'exact.json', pins.exact);
    await publish(dir, 'script.js', pins.source);
    await publish(dir, 'args.json', JSON.stringify(pins.args));
    await publish(dir, 'agents.json', JSON.stringify(pins.agents));
    const inputs: Record<string, string> = Object.create(null);
    for (const [index, [name, bytes]] of Object.entries(pins.inputs).entries()) {
      const file = `${index}.input`; await publish(join(dir, 'inputs'), file, Buffer.from(bytes, 'base64'));
      inputs[name] = join(dir, 'inputs', file);
    }
    await publish(dir, 'inputs.json', JSON.stringify(inputs));
    const { origin, exact, inputs: _bytes, ...kept } = pins;
    return { pins: { ...kept, inputs: {} }, scriptPath: join(dir, 'script.js'), inputs,
      originPath: origin === undefined ? undefined : join(dir, 'origin.jsonl'),
      exactPath: exact === undefined ? undefined : join(dir, 'exact.json') };
  }
  /** A1: The pinned files of one revision. The first publication verifies the staged snapshot and ends with `pins.json`:
   *  the in-memory pins and the sha256 of every published file, keyed by the snapshot hash. Later starts read that small
   *  record instead of parsing and re-publishing the snapshot (which can hold a multi-megabyte origin branch per
   *  workflow), and use it only when it is well formed, names this snapshot, its pins hash to its digest and every file
   *  hashes as recorded — otherwise they take the snapshot path, whose byte comparison reports a changed file as a
   *  conflict, and record it again. */
  private async pinnedFiles(wid: string, revision: number, intent: Entry, verify = true): Promise<Pick<Workflow, 'pins' | 'scriptPath' | 'inputs' | 'originPath' | 'exactPath'>> {
    const dir = revision === 1 ? pinnedDir(this.ledgers.home, wid) : join(pinnedDir(this.ledgers.home, wid), `r${revision}`);
    const ref = intent.pins ? undefined : intent.snapshot as SnapshotRef | undefined;
    const hash = ref?.hash ?? contentHash(intent.pins);
    const recorded = await this.recorded(dir, hash, verify).catch(() => undefined);
    if (recorded) return recorded;
    const files = await this.publishPins(wid, revision, await this.pinned(intent));
    {
      const hashes: Record<string, string> = {};
      for (const name of publishedFiles(Object.values(files.inputs).map(path => relative(dir, path)), files.originPath !== undefined, files.exactPath !== undefined)) hashes[name] = await fileHash(join(dir, name));
      const body: Omit<PinRecord, 'digest'> = { snapshot: hash, pins: files.pins,
        inputs: Object.fromEntries(Object.entries(files.inputs).map(([name, path]) => [name, relative(dir, path)])), origin: files.originPath !== undefined, exact: files.exactPath !== undefined, files: hashes };
      await replaceFile(dir, 'pins.json', JSON.stringify({ ...body, digest: contentHash(body) }));
    }
    return files;
  }
  /** The files `pins.json` in `dir` records for snapshot `hash`, when the record and every file verify; else undefined.
   *  Without `verify`, only the record's form is checked (its digest and the file hashes are left to `ready`). */
  private async recorded(dir: string, hash: string, verify: boolean | 'record' = true): Promise<Pick<Workflow, 'pins' | 'scriptPath' | 'inputs' | 'originPath' | 'exactPath'> | undefined> {
    const record = JSON.parse(await readFile(join(dir, 'pins.json'), 'utf8')) as PinRecord;
    const files = pinRecordFiles(dir, hash, record, verify !== false);
    if (!files) return undefined;
    if (verify === true) for (const name of Object.keys(record.files)) if (record.files[name] !== await fileHash(join(dir, name))) return undefined;
    return files;
  }
  /** P14, A2: Publish a new revision only after the engine has retired its predecessor. */
  async revise(intent: Entry): Promise<void> {
    const wf = this.workflows.get(intent.wid as string)!;
    if (wf.revision >= Number(intent.revision)) return;
    const revision = Number(intent.revision), files = await this.pinnedFiles(wf.wid, revision, intent);
    await wf.journal.append('revised', { rid: intent.rid, revision, snapshot: intent.snapshot });
    Object.assign(wf, files, { revision });
    this.unverified.delete(wf.wid);
  }
  private pinIntent(wf: Workflow): Entry {
    const intent = wf.revision === 1 ? this.index().createByWid.get(wf.wid)
      : wf.journal.loaded === false ? wf.settled?.revised : wf.journal.entries().findLast(e => e.type === 'revised');
    if (!intent) throw new Error(`Missing pinned revision: ${wf.wid}@${wf.revision}`);
    return intent;
  }
  /** Reload metadata with ready's form/digest checks and immutable-snapshot fallback, without rechecking file bytes. */
  private releasedPins(wf: Workflow): Pins {
    const intent = this.pinIntent(wf), hash = intent.pins ? contentHash(intent.pins) : (intent.snapshot as SnapshotRef).hash;
    const dir = wf.revision === 1 ? pinnedDir(this.ledgers.home, wf.wid) : join(pinnedDir(this.ledgers.home, wf.wid), `r${wf.revision}`);
    try {
      const recorded = pinRecordFiles(dir, hash, JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8')) as PinRecord, true);
      if (recorded) return recorded.pins;
    } catch { /* The same immutable fallback as ready's asynchronous reload. */ }
    let source = intent.pins as Pins | undefined;
    if (!source) {
      const ref = intent.snapshot as SnapshotRef | undefined;
      if (!ref) throw new Error('Missing pinned snapshot');
      const snapshot = JSON.parse(readFileSync(join(this.ledgers.home, ref.path), 'utf8')) as Snapshot;
      if (contentHash(snapshot) !== ref.hash || !snapshot.pins) throw new Error('Staged snapshot hash mismatch');
      source = snapshot.pins;
    }
    const { origin: _origin, exact: _exact, inputs: _inputs, ...pins } = source;
    return { ...pins, inputs: {} };
  }
  /** Whether the workflow's pins are in memory (not released behind the lazy accessor). */
  pinsResident(wf: Workflow): boolean { return !Object.getOwnPropertyDescriptor(wf, 'pins')?.get; }
  /** Release terminal pins. The next read caches checked metadata until the same idle release runs again. */
  releasePins(wf: Workflow): void {
    clearTimeout(this.pinRest.get(wf.wid)); this.pinRest.delete(wf.wid);
    if (Object.getOwnPropertyDescriptor(wf, 'pins')?.get) return;
    Object.defineProperty(wf, 'pins', this.pinAccessors);
  }
  /** A1: Verify the pinned files of a workflow materialized unverified (a terminal one) before its script, inputs, origin
   *  or pins are used again: the record's digest and every file's hash, else the snapshot path (which republishes a
   *  missing file and refuses a changed one). Nothing evaluates from a file that does not hash as recorded. Idempotent;
   *  a refusal is raised again by every later call. */
  async ready(wf: Workflow): Promise<void> {
    if (!this.unverified.has(wf.wid)) {
      const revision = wf.revision, unloaded = Object.getOwnPropertyDescriptor(wf, 'pins')?.get;
      if (unloaded) {
        const intent = this.pinIntent(wf);
        const dir = wf.revision === 1 ? pinnedDir(this.ledgers.home, wf.wid) : join(pinnedDir(this.ledgers.home, wf.wid), `r${wf.revision}`);
        const hash = intent.pins ? contentHash(intent.pins) : (intent.snapshot as SnapshotRef).hash;
        const recorded = await this.recorded(dir, hash, 'record').catch(() => undefined);
        // These files were verified in this process. If their cache record changed, recover the same pins from the
        // immutable snapshot, without changing when file verification is required.
        const pins = recorded?.pins ?? await (async () => {
          const { origin: _origin, exact: _exact, inputs: _inputs, ...kept } = await this.pinned(intent); return { ...kept, inputs: {} };
        })();
        if (wf.revision === revision && Object.getOwnPropertyDescriptor(wf, 'pins')?.get === unloaded) wf.pins = pins;
      }
      this.restPins(wf);
      return;
    }
    let run = this.verifying.get(wf.wid);
    if (!run) {
      run = (async () => {
        const pending = this.unverified.get(wf.wid);
        if (!pending) return;
        const revision = wf.revision, files = await this.pinnedFiles(wf.wid, revision, pending);
        if (this.workflows.get(wf.wid) !== wf || this.unverified.get(wf.wid) !== pending) return; // A revision or owner changed meanwhile.
        if (revision === wf.revision) Object.assign(wf, files);
        this.unverified.delete(wf.wid);
      })().finally(() => this.verifying.delete(wf.wid));
      this.verifying.set(wf.wid, run);
    }
    try { await run; } finally { this.restPins(wf); }
  }
  /** Whether a workflow's pinned files were verified in this process (see ready). */
  verified(wid: string): boolean { return !this.unverified.has(wid); }
  /** P32: Rebuild a historical ticket from that revision's immutable snapshot. */
  async atRevision(wf: Workflow, revision: number): Promise<Workflow> {
    if (revision === wf.revision) { await this.ready(wf); return wf; }
    const intent = revision === 1
      ? this.index().createByWid.get(wf.wid)
      : wf.journal.entries().find(e => e.type === 'revised' && e.revision === revision);
    if (!intent) throw new Error(`Missing pinned revision: ${wf.wid}@${revision}`);
    const { wid, origin, cwd, journal, settled } = wf;
    return { wid, origin, cwd, journal, ...(settled ? { settled } : {}), revision, ...await this.pinnedFiles(wid, revision, intent) };
  }
  /** A1, housekeeping: Wids with a committed pruned entry; they are gone and never materialize again. */
  pruned(): ReadonlySet<string> { return this.index().pruned; }
  /** Housekeeping: Bytes a prune of `wid` frees: its workflow directory and the staging dirs of its requests. */
  async footprint(wid: string): Promise<number> {
    let total = await diskUsage(workflowDir(this.ledgers.home, wid));
    for (const rid of this.stagedRids(wid)) total += await diskUsage(this.stagePath(rid));
    return total;
  }
  private stagedRids(wid: string): string[] {
    return [...this.index().rids.get(wid) ?? []];
  }
  /** Record a workflow's latest settled cache entry so cache/settled/index.bin includes it on flush. */
  noteSettled(wf: Workflow, record: SettledRecord): void {
    this.settledRecords.set(wf, record);
    this.settledIndexDirty = true;
  }
  /** Drop a workflow's settled cache entry (e.g. after journal append, non-settled check, or quarantine). */
  clearSettled(wf: Workflow | undefined): void {
    if (wf && this.settledRecords.delete(wf)) this.settledIndexDirty = true;
  }
  private clearSettledByWid(wid: string): void {
    this.clearSettled(this.workflows.get(wid));
  }
  /** Persist cache/settled/index.bin if any settled workflow was added, updated, invalidated, or pruned. */
  flushSettledIndex(): void {
    if (!this.settledIndexDirty) return;
    const records = new Map<string, SettledRecord>();
    for (const [wid, wf] of this.workflows) {
      const record = this.settledRecords.get(wf);
      if (record) records.set(wid, record);
    }
    writeSettledIndex(this.ledgers.home, records);
    this.settledIndexDirty = false;
  }
  /** A1, A2: Retire a pruned workflow's handle after its pruned entry is committed; nothing appends to it again. */
  async drop(wid: string): Promise<void> {
    clearTimeout(this.pinRest.get(wid)); this.pinRest.delete(wid);
    const wf = this.workflows.get(wid);
    this.clearSettled(wf);
    if (wf) wf.journal.onAppend = undefined;
    this.workflows.delete(wid);
    await wf?.journal.close();
  }
  /** Housekeeping: Remove a pruned workflow's files; idempotent, so recovery can finish an interrupted removal. */
  async remove(wid: string): Promise<void> {
    await rm(workflowDir(this.ledgers.home, wid), { recursive: true, force: true });
    await syncDirectory(join(this.ledgers.home, 'w')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    for (const rid of this.stagedRids(wid)) await rm(this.stagePath(rid), { recursive: true, force: true });
    await syncDirectory(join(this.ledgers.home, 'staging')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    // Readers' caches of it (derived, never authoritative: no sync needed).
    await rm(join(digestDir(this.ledgers.home), `${wid}.json`), { force: true });
    await rm(settledPath(this.ledgers.home, wid), { force: true });
    const cached = await readdir(digestDir(this.ledgers.home)).catch(error => { if (error.code !== 'ENOENT') throw error; return []; });
    for (const name of cached) if (name.startsWith(`${wid}.json.`) && name.endsWith('.tmp')) await rm(join(digestDir(this.ledgers.home), name), { force: true });
    await rm(join(factsDir(this.ledgers.home), wid), { recursive: true, force: true });
  }
  /** Finish any interrupted pruned-workflow removals in two phases: remove authoritative workflow/staging trees and
   *  sync both roots once (retrying any prior interrupted or failed directory sync in O(1)), then scan derived cache
   *  directories once so readers cannot publish a new digest for a still-live journal between scan and unlink. */
  private async removePruned(pruned: ReadonlySet<string>): Promise<void> {
    const home = this.ledgers.home;
    const wRoot = join(home, 'w'), stagingRoot = join(home, 'staging');
    const digests = digestDir(home), settledRoot = join(cacheDir(home), 'settled'), facts = factsDir(home);
    const listOrEmpty = (dir: string) => readdir(dir).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
      throw error;
    });
    const fallbackAll = async () => {
      for (const wid of pruned) {
        try { await this.remove(wid); }
        catch (error) { console.error(`durable-subagents: removal of pruned workflow ${wid} failed, retrying at next start: ${String(error)}`); }
      }
    };
    let wNames: string[], stagingNames: string[];
    try {
      [wNames, stagingNames] = await Promise.all([listOrEmpty(wRoot), listOrEmpty(stagingRoot)]);
    } catch {
      await fallbackAll();
      return;
    }
    const wSet = new Set(wNames), stagingSet = new Set(stagingNames);
    for (const wid of pruned) {
      try {
        const hasW = wSet.has(wid);
        const rids = this.stagedRids(wid).filter(rid => !rid || rid === '.' || rid === '..' || stagingSet.has(encodeURIComponent(rid)));
        if (!hasW && !rids.length) continue;
        if (hasW) await rm(workflowDir(home, wid), { recursive: true, force: true });
        for (const rid of rids) await rm(this.stagePath(rid), { recursive: true, force: true });
      } catch (error) {
        console.error(`durable-subagents: removal of pruned workflow ${wid} failed, retrying at next start: ${String(error)}`);
      }
    }
    try { await syncDirectory(wRoot).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
    catch (error) { console.error(`durable-subagents: directory sync after pruned workflow removal failed: ${String(error)}`); }
    try { await syncDirectory(stagingRoot).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
    catch (error) { console.error(`durable-subagents: directory sync after pruned staging removal failed: ${String(error)}`); }
    // Phase 2: scan derived caches only after workflow journals are gone so concurrent readers cannot slip in a digest.
    let digestNames: string[], settledNames: string[], factsNames: string[];
    try {
      [digestNames, settledNames, factsNames] = await Promise.all([
        listOrEmpty(digests), listOrEmpty(settledRoot), listOrEmpty(facts),
      ]);
    } catch {
      await fallbackAll();
      return;
    }
    const settledSet = new Set(settledNames), factsSet = new Set(factsNames);
    const digestJson = new Set<string>(), digestTmps = new Map<string, string[]>();
    for (const name of digestNames) {
      if (name.endsWith('.json')) {
        const wid = name.slice(0, -5);
        if (pruned.has(wid)) digestJson.add(wid);
      } else if (name.endsWith('.tmp')) {
        const dot = name.indexOf('.json.');
        if (dot > 0) {
          const wid = name.slice(0, dot);
          if (pruned.has(wid)) {
            let list = digestTmps.get(wid);
            if (!list) digestTmps.set(wid, list = []);
            list.push(name);
          }
        }
      }
    }
    for (const wid of pruned) {
      const hasDigest = digestJson.has(wid);
      const tmps = digestTmps.get(wid);
      const hasSettled = settledSet.has(`${wid}.json`);
      const hasFacts = factsSet.has(wid);
      if (!hasDigest && !tmps && !hasSettled && !hasFacts) continue;
      try {
        if (hasDigest) await rm(join(digests, `${wid}.json`), { force: true });
        if (hasSettled) await rm(settledPath(home, wid), { force: true });
        if (tmps) for (const name of tmps) await rm(join(digests, name), { force: true });
        if (hasFacts) await rm(join(facts, wid), { recursive: true, force: true });
      } catch (error) {
        console.error(`durable-subagents: removal of pruned workflow ${wid} failed, retrying at next start: ${String(error)}`);
      }
    }
  }
  /** Pre-verify settled workflows concurrently (read-only) before sequential deterministic registration.
   *  If descriptor pressure (EMFILE/ENFILE) occurs under concurrency, drain in-flight workers and finish serially. */
  private async verifySettledBatch(
    intents: readonly Entry[],
    indexRecords: ReadonlyMap<string, SettledRecord>,
  ): Promise<Map<string, { settled: SettledRecord; journal: JournalHandle; fromIndex: boolean }>> {
    const verified = new Map<string, { settled: SettledRecord; journal: JournalHandle; fromIndex: boolean }>();
    if (!intents.length) return verified;
    const home = this.ledgers.home;
    const verifyOne = async (intent: Entry, rethrowFdLimit: boolean) => {
      const wid = String(intent.wid);
      if (this.workflows.has(wid)) return;
      const path = journalPath(home, wid);
      const opts = rethrowFdLimit ? { rethrowFdLimit: true } : undefined;
      const indexed = indexRecords.get(wid);
      if (indexed) {
        const handle = await openLazyJournal(path, indexed.journal, opts);
        if (handle) {
          verified.set(wid, { settled: indexed, journal: handle, fromIndex: true });
          return;
        }
      }
      const disk = await readSettledAsync(home, wid, opts);
      if (disk) {
        const handle = await openLazyJournal(path, disk.journal, opts);
        if (handle) verified.set(wid, { settled: disk, journal: handle, fromIndex: false });
      }
    };
    const concurrency = Math.min(32, intents.length);
    const retrySerial: Entry[] = [];
    let cursor = 0;
    let throttled = false;
    const worker = async () => {
      while (!throttled && cursor < intents.length) {
        const intent = intents[cursor++]!;
        try {
          await verifyOne(intent, true);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'EMFILE' || code === 'ENFILE') {
            throttled = true;
            retrySerial.push(intent);
            return;
          }
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (retrySerial.length || cursor < intents.length) {
      for (const intent of retrySerial) await verifyOne(intent, false);
      while (cursor < intents.length) await verifyOne(intents[cursor++]!, false);
    }
    return verified;
  }
  /** Register an already-verified lazy settled workflow without decoding its journal or reading pins.json. */
  private async materializeLazy(intent: Entry, settled: SettledRecord, lazy: JournalHandle): Promise<Workflow> {
    const wid = intent.wid as string, existing = this.workflows.get(wid);
    if (existing) { await lazy.close(); return existing; }
    try {
      const current = settled.revised ?? intent;
      const dir = settled.revision === 1 ? pinnedDir(this.ledgers.home, wid) : join(pinnedDir(this.ledgers.home, wid), `r${settled.revision}`);
      const facts: SettledFacts = { revision: settled.revision, ...(settled.revised ? { revised: settled.revised } : {}), done: settled.done, resumed: settled.resumed, quiet: settled.quiet, calls: settled.calls, sweep: settled.sweep };
      const wf: Workflow = { wid, revision: settled.revision, origin: intent.origin as string, cwd: intent.cwd as string, journal: lazy, pins: undefined as unknown as Pins, scriptPath: join(dir, 'script.js'), inputs: {}, settled: facts, ...(intent.wake ? { wake: intent.wake as Workflow['wake'] } : {}) };
      this.releasePins(wf);
      this.unverified.set(wid, current);
      this.settledRecords.set(wf, settled);
      lazy.onAppend = () => { this.clearSettledByWid(wid); this.appended?.(wid); };
      this.workflows.set(wid, wf);
      if (!this.index().created.has(String(intent.rid))) await this.ledgers.orch.append(JT.created, { rid: intent.rid, wid, origin: intent.origin });
      return wf;
    } catch (error) { this.workflows.delete(wid); this.unverified.delete(wid); await lazy.close(); throw error; }
  }
  /** A1, A5: Restore committed revisions; the engine reconciles pending retirement intents. A pruned wid is never
   *  materialized again; its interrupted removal is finished here (a failure is reported and retried next start). */
  async recover(): Promise<void> {
    const pruned = this.pruned();
    if (pruned.size > 0) await this.removePruned(pruned);
    const { records: indexRecords, loaded: indexLoaded } = readSettledIndex(this.ledgers.home);
    const activeIntents: Entry[] = [];
    const seen = new Set<string>();
    for (const intent of [...this.index().createIntents]) {
      const wid = String(intent.wid);
      if (pruned.has(wid) || seen.has(wid)) continue;
      seen.add(wid);
      activeIntents.push(intent);
    }
    const verified = await this.verifySettledBatch(activeIntents, indexRecords);
    let fromIndexHits = 0, fromDiskHits = 0;
    for (const hit of verified.values()) {
      if (hit.fromIndex) fromIndexHits++;
      else fromDiskHits++;
    }
    if (!indexLoaded || fromDiskHits > 0 || fromIndexHits !== indexRecords.size) this.settledIndexDirty = true;
    try {
      for (const intent of activeIntents) {
        const wid = String(intent.wid);
        const hit = verified.get(wid);
        if (hit) {
          verified.delete(wid);
          await this.materializeLazy(intent, hit.settled, hit.journal);
        } else {
          await this.materialize(intent, false);
        }
      }
    } finally {
      if (verified.size) await Promise.allSettled([...verified.values()].map(h => h.journal.close()));
    }
  }
  /** A1: A workflow that already ended (its journal's current revision is terminal) is materialized from its pinned
   *  files' record without verifying them (see ready): a start does not hash the pinned files of finished history. */
  private async materialize(intent: Entry, trySettled = true): Promise<Workflow> {
    const wid = intent.wid as string, existing = this.workflows.get(wid);
    if (existing) return existing;
    if (this.pruned().has(wid)) throw new Error(`Workflow ${wid} was pruned`);
    const path = journalPath(this.ledgers.home, wid);
    const fallbackPins = (): PinnedFiles => ({
      pins: { source: '', args: null, agents: [], inputs: {} }, scriptPath: join(pinnedDir(this.ledgers.home, wid), 'script.js'), inputs: {},
    });
    // A settled workflow (settled.ts) whose journal is still what its record describes opens without decoding it,
    // and leaves pins unloaded behind the lazy accessor until ready() verifies and populates them on live use.
    if (trySettled) {
      const settled = readSettled(this.ledgers.home, wid), lazy = settled && await openLazyJournal(path, settled.journal);
      if (settled && lazy) return this.materializeLazy(intent, settled, lazy);
    }
    // A new workflow publishes its pins before its journal exists (a failed publication leaves no journal).
    // If a prior quarantine moved journal.jsonl aside as journal.jsonl.corrupt-* and crashed before publishing the
    // replacement journal, finish the quarantine instead of treating the workflow as fresh and re-running it.
    const fresh = await stat(path).then(() => false, error => { if (error.code === 'ENOENT') return true; throw error; });
    const interruptedAside = fresh ? await this.existingCorruptAside(path) : undefined;
    const first = fresh && !interruptedAside ? await this.pinnedFiles(wid, 1, intent) : undefined;
    let journal: JournalHandle;
    let quarantined = false;
    if (interruptedAside) {
      journal = await this.quarantineJournal(intent, path, undefined, interruptedAside);
      quarantined = true;
    } else {
      try {
        journal = await openJournal(path);
      } catch (error) {
        if (!(error instanceof JournalCorrupt)) throw error;
        journal = await this.quarantineJournal(intent, path, error);
        quarantined = true;
      }
    }
    let wf: Workflow;
    try {
      const entries = journal.entries(), revised = entries.findLast(e => e.type === 'revised');
      const revision = revised ? Number(revised.revision) : 1, current = revised ?? intent;
      // terminalEntry over the whole journal: a `revised` after the last done supersedes it, as in the revision's view.
      const ended = !first && entries.length > 0 && terminalEntry(entries) !== undefined;
      const isQuarantined = quarantined || entries.some(e => e.type === JT.done && e.quarantined === true);
      const files = isQuarantined
        ? await this.pinnedFiles(wid, revision, current, false).catch(fallbackPins)
        : first ?? (ended ? await this.pinnedFiles(wid, revision, current, false) : await this.pinnedFiles(wid, 1, intent));
      wf = { wid, revision: ended ? revision : 1, origin: intent.origin as string, cwd: intent.cwd as string, journal, ...files, ...(intent.wake ? { wake: intent.wake as Workflow['wake'] } : {}) };
      if (ended) { this.releasePins(wf); this.unverified.set(wid, current); }
    } catch (error) { await journal.close(); throw error; }
    journal.onAppend = () => { this.clearSettledByWid(wid); this.appended?.(wid); };
    this.workflows.set(wid, wf);
    if (!journal.entries().length) await journal.append('wf-created', { rid: intent.rid, origin: intent.origin, cwd: intent.cwd, revision: 1,
      ...(intent.name !== undefined ? { name: intent.name } : {}), ...(intent.wake ? { wake: intent.wake } : {}) });
    const revised = journal.entries().findLast(e => e.type === 'revised');
    if (revised && wf.revision !== Number(revised.revision)) Object.assign(wf, await this.pinnedFiles(wid, Number(revised.revision), revised), { revision: Number(revised.revision) });
    if (!this.index().created.has(String(intent.rid))) await this.ledgers.orch.append(JT.created, { rid: intent.rid, wid, origin: intent.origin });
    return wf;
  }
  /** Find an existing `journal.jsonl.corrupt-*` left by a quarantine that crashed before replacing `path`. */
  private async existingCorruptAside(path: string): Promise<string | undefined> {
    const dir = dirname(path), prefix = `${basename(path)}.corrupt-`;
    const names = await readdir(dir).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]; throw error; });
    const hit = names.filter(name => name.startsWith(prefix)).sort().at(-1);
    return hit ? join(dir, hit) : undefined;
  }
  /** Quarantine a corrupt workflow journal aside (preserving it as `journal.jsonl.corrupt-<ms>`) and replace it with
   *  an atomic terminal `failed` journal so one damaged workflow never crash-loops the whole host orchestrator. */
  private async quarantineJournal(intent: Entry, path: string, error?: JournalCorrupt, existingAside?: string): Promise<JournalHandle> {
    const wid = intent.wid as string, dir = dirname(path), now = Date.now();
    const aside = existingAside ?? (() => {
      const baseAside = `${path}.corrupt-${now}`;
      return existsSync(baseAside) ? `${baseAside}-${ulid().slice(-6)}` : baseAside;
    })();
    const reason = error ? `${error.message}; quarantined as ${aside}` : `Journal corruption detected during earlier recovery; quarantined as ${aside}`;
    const orchEntries = this.ledgers.orch.entries();
    const ledgerState = foldLedger(emptyLedger(), orchEntries);
    const prefix = `${wid}@`;
    const orphanedExecs = [...new Set(holdings(ledgerState).map(h => String(h.exec)).filter(exec => exec.startsWith(prefix)))];
    const coveredCalls = new Set(orphanedExecs.map(exec => {
      const cut = exec.lastIndexOf('#');
      return cut > 0 ? exec.slice(0, cut) : exec;
    }));
    const orphanedWriterCalls = [...new Set([...ledgerState.writers.values()].map(w => w.call).filter(call => call.startsWith(prefix) && !coveredCalls.has(call)))];
    const lastRevise = orchEntries
      .filter(e => e.type === 'revise-intent' && String(e.wid) === wid)
      .reduce<Entry | undefined>((best, e) => (!best || Number(e.revision) > Number(best.revision) ? e : best), undefined);
    const lines: string[] = [];
    let seq = 0;
    const push = (type: string, fields: Record<string, unknown>) => {
      lines.push(frameLine(JSON.stringify({ ...fields, seq: ++seq, ts: now, type })));
    };
    push('wf-created', { rid: intent.rid, origin: intent.origin, cwd: intent.cwd, revision: 1,
      ...(intent.name !== undefined ? { name: intent.name } : {}), ...(intent.wake ? { wake: intent.wake } : {}) });
    // Record every orphaned execution and writer-holding call durably so recovery and sweep keep their slots and writer
    // locks held until containment proves their processes have exited.
    for (const exec of orphanedExecs) {
      const cut = exec.lastIndexOf('#');
      push('quarantine-exec', { call: cut > 0 ? exec.slice(0, cut) : exec, exec });
    }
    for (const call of orphanedWriterCalls) {
      push('quarantine-exec', { call, exec: `command:${call}#1` });
      push('quarantine-exec', { call, exec: `command:${call}#2` });
    }
    if (lastRevise && Number(lastRevise.revision) > 1) {
      push('revised', {
        rid: lastRevise.rid,
        revision: Number(lastRevise.revision),
        ...(lastRevise.snapshot !== undefined ? { snapshot: lastRevise.snapshot } : {}),
        ...(lastRevise.pins !== undefined ? { pins: lastRevise.pins } : {}),
      });
    }
    push(JT.done, { status: 'failed', error: reason, quarantined: true });
    const temp = join(dir, `.${ulid()}.tmp`);
    const f = await open(temp, 'wx', 0o600);
    try { await f.writeFile(lines.join('')); await f.sync(); } finally { await f.close(); }
    try {
      if (!existingAside) await replacePath(path, aside);
      await replacePath(temp, path);
      await syncDirectory(dir);
    } catch (replaceError) {
      await rm(temp, { force: true }).catch(() => {});
      throw replaceError;
    }
    this.quarantined.add(wid);
    forgetJournalSnapshot(path);
    await rm(settledPath(this.ledgers.home, wid), { force: true });
    await rm(join(digestDir(this.ledgers.home), `${wid}.json`), { force: true });
    console.error(`durable-subagents: workflow ${wid} journal corrupt, failing workflow: ${reason}`);
    return openJournal(path);
  }
  /** A1: Close shared journals only after engine and executor activity retires. */
  async close(): Promise<void> {
    this.flushSettledIndex();
    for (const timer of this.pinRest.values()) clearTimeout(timer);
    this.pinRest.clear();
    const results = await Promise.allSettled([...this.workflows.values()].map(w => w.journal.close()));
    const rejected = results.find(r => r.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
  }
}
