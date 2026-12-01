// $DSA_HOME/config.json for the orchestrator: read at start and again whenever the file changes, so a new slot limit,
// pool order or K-parameter needs no orchestrator restart (a restart at the wrong moment used to cost a dispatch).
// Orchestrator ledger entries: config{hash,config} — the settings in effect from then on (at start, or after a change);
// config-rejected{hash,error} — a changed file that was not applied; the settings before it stay in effect.
// A reload changes the shared config object in place: every later read sees it (the next slot acquisition, model
// resolution or check). Slots already held are kept when a limit drops; timers of running executions keep their period, and the waiting check
// period (k.waitCheckMs) is read once at orchestrator start.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { contentHash } from "../kernel/ids.ts";
import type { JournalHandle } from "../types.ts";
import type { OrchestratorConfig } from "./contract.ts";
import { routerAllowEnvEntryProblem } from "./router.ts";

/** The keys the orchestrator reads; config.json also holds pi-side settings (ui, onQuit) that it ignores. */
const KEYS = ["defaultModel", "pools", "providers", "memory", "limits", "maxRunning", "maxWipPerOrigin", "defaultUsageBudget", "freezePaths", "router", "writerLock", "askRequireDecision", "exactCapture", "k"] as const;
const K = ["lossBound", "checkpointMs", "stallMs", "progressMs", "switchTimeoutMs", "idleExitMs", "trackerMs", "hibernateMs", "spawnBudget", "probeMs", "eventRetentionMs", "waitCheckMs", "resumeSpillMs"];

export const configPath = (home: string) => join(home, "config.json");

/** The orchestrator's part of a parsed config.json. */
export function orchestratorSettings(raw: unknown): OrchestratorConfig {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return Object.fromEntries(KEYS.filter(k => value[k] !== undefined).map(k => [k, value[k]])) as OrchestratorConfig;
}
export const configHash = (config: OrchestratorConfig) => contentHash(orchestratorSettings(config)).slice(0, 12);

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const MAX_ROUTER_TIMEOUT_MS = 2_147_483_647;
/** What is wrong with a parsed config.json for the orchestrator, or undefined. Unknown keys are allowed. */
export function configProblem(raw: unknown): string | undefined {
  if (!record(raw)) return "config.json must be a JSON object";
  const { defaultModel, pools, providers, memory, limits, maxRunning, maxWipPerOrigin, defaultUsageBudget, freezePaths, router, writerLock, askRequireDecision, exactCapture, k } = raw;
  if (askRequireDecision !== undefined && typeof askRequireDecision !== "boolean") return 'askRequireDecision must be a boolean';
  if (exactCapture !== undefined && typeof exactCapture !== "boolean") return "exactCapture must be a boolean";
  if (writerLock !== undefined && writerLock !== "queue" && writerLock !== "off") return 'writerLock must be "queue" or "off"';
  if (defaultModel !== undefined && typeof defaultModel !== "string") return "defaultModel must be a string";
  if (maxRunning !== undefined && (!Number.isSafeInteger(maxRunning) || Number(maxRunning) < 1)) return "maxRunning must be a positive integer";
  if (maxWipPerOrigin !== undefined && (!Number.isSafeInteger(maxWipPerOrigin) || Number(maxWipPerOrigin) < 1)) return "maxWipPerOrigin must be a positive integer";
  if (defaultUsageBudget !== undefined) {
    if (!record(defaultUsageBudget)) return "defaultUsageBudget must be { costUsd?, tokens? }";
    for (const key of Object.keys(defaultUsageBudget)) {
      if (key !== "costUsd" && key !== "tokens") return `defaultUsageBudget.${key} is not a budget key (costUsd, tokens)`;
    }
    if (defaultUsageBudget.costUsd === undefined && defaultUsageBudget.tokens === undefined)
      return "defaultUsageBudget must set at least one of costUsd or tokens";
    for (const key of ["costUsd", "tokens"] as const) {
      if (defaultUsageBudget[key] !== undefined && !count(defaultUsageBudget[key]))
        return `defaultUsageBudget.${key} must be a nonnegative number`;
    }
  }
  if (freezePaths !== undefined) {
    if (!Array.isArray(freezePaths) || !freezePaths.every(v => typeof v === "string" && v.trim() !== ""))
      return "freezePaths must be an array of non-empty strings";
  }
  if (router !== undefined) {
    if (!record(router)) return "router must be a JSON object";
    const routerKeys = ["url", "command", "outcomeUrl", "headers", "allowEnv", "tokenEnv", "outcomeTokenEnv", "timeoutMs", "onError", "holdProviderSlots"];
    for (const key of Object.keys(router)) {
      if (!routerKeys.includes(key)) return `router.${key} is not a router key (${routerKeys.join(", ")})`;
    }
    const hasUrl = router.url !== undefined, hasCommand = router.command !== undefined;
    if (hasUrl === hasCommand) return "router must set exactly one of url or command";
    if (hasUrl) {
      if (typeof router.url !== "string" || !router.url.trim()) return "router.url must be a non-empty http(s) URL";
      try {
        const parsed = new URL(router.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "router.url must be an http:// or https:// URL";
      } catch { return "router.url must be a valid http(s) URL"; }
    }
    if (hasCommand) {
      if (!Array.isArray(router.command) || !router.command.length || !router.command.every(v => typeof v === "string") || !String(router.command[0]).trim())
        return "router.command must be a non-empty array of strings";
    }
    if (router.outcomeUrl !== undefined) {
      if (typeof router.outcomeUrl !== "string" || !router.outcomeUrl.trim()) return "router.outcomeUrl must be a non-empty http(s) URL";
      try {
        const parsed = new URL(router.outcomeUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "router.outcomeUrl must be an http:// or https:// URL";
      } catch { return "router.outcomeUrl must be a valid http(s) URL"; }
    }
    if (router.headers !== undefined) {
      if (!record(router.headers)) return "router.headers must map header names to strings";
      for (const [hk, hv] of Object.entries(router.headers)) {
        if (!hk.trim() || typeof hv !== "string") return `router.headers.${hk} must be a string`;
      }
    }
    if (router.allowEnv !== undefined) {
      if (!Array.isArray(router.allowEnv)) return "router.allowEnv must be an array of env var names or <PREFIX>_* patterns";
      for (const [i, entry] of router.allowEnv.entries()) {
        const err = routerAllowEnvEntryProblem(entry);
        if (err) return `router.allowEnv[${i}] ${err}`;
      }
    }
    if (router.tokenEnv !== undefined && (typeof router.tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(router.tokenEnv)))
      return "router.tokenEnv must be a valid environment variable name";
    if (router.outcomeTokenEnv !== undefined && (typeof router.outcomeTokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(router.outcomeTokenEnv)))
      return "router.outcomeTokenEnv must be a valid environment variable name";
    if (router.timeoutMs !== undefined && (!Number.isSafeInteger(router.timeoutMs) || Number(router.timeoutMs) < 1 || Number(router.timeoutMs) > MAX_ROUTER_TIMEOUT_MS))
      return `router.timeoutMs must be an integer between 1 and ${MAX_ROUTER_TIMEOUT_MS}`;
    if (router.onError !== undefined && router.onError !== "wait" && router.onError !== "local" && router.onError !== "fail")
      return 'router.onError must be "wait", "local", or "fail"';
    if (router.holdProviderSlots !== undefined && typeof router.holdProviderSlots !== "boolean")
      return "router.holdProviderSlots must be a boolean";
  }
  if (pools !== undefined) {
    if (!record(pools)) return "pools must map names to model lists";
    for (const [name, list] of Object.entries(pools)) {
      if (!Array.isArray(list) || !list.length) return `pools.${name} must be a nonempty list of "provider/id[:thinking]" or { model, afterMs }`;
      for (const [i, m] of list.entries()) {
        if (typeof m === "string" && m) continue;
        const at = `pools.${name}[${i}]`;
        if (!record(m)) return `${at} must be "provider/id[:thinking]" (or a pool name) or { model, afterMs }`;
        if (typeof m.model !== "string" || !m.model) return `${at}.model must be "provider/id[:thinking]" or a pool name`;
        if (m.afterMs !== undefined && !(count(m.afterMs) && Number(m.afterMs) > 0)) return `${at}.afterMs must be a positive number of milliseconds`;
        const extra = Object.keys(m).find(k => k !== "model" && k !== "afterMs");
        if (extra) return `${at}.${extra} is not a pool entry key (model, afterMs)`;
      }
    }
  }
  if (providers !== undefined) {
    if (!record(providers)) return "providers must map provider names to { slots }";
    for (const [name, p] of Object.entries(providers)) {
      // `slots` may be omitted when `models` is given: then only the model limits apply.
      if (!record(p) || (p.slots !== undefined || p.models === undefined) && (!Number.isSafeInteger(p.slots) || Number(p.slots) < 0)) return `providers.${name}.slots must be a nonnegative integer`;
      if (p.models !== undefined) {
        if (!record(p.models)) return `providers.${name}.models must map model ids to { slots }`;
        for (const [id, m] of Object.entries(p.models)) {
          if (!record(m) || !Number.isSafeInteger(m.slots) || Number(m.slots) < 0) return `providers.${name}.models.${id}.slots must be a nonnegative integer`;
          const extra = Object.keys(m).find(k => k !== "slots");
          if (extra) return `providers.${name}.models.${id}.${extra} is not a model entry key (slots)`;
        }
      }
      if (p.exhaustedPatterns !== undefined) {
        if (!Array.isArray(p.exhaustedPatterns) || p.exhaustedPatterns.some(v => typeof v !== "string"))
          return `providers.${name}.exhaustedPatterns must be a list of regular expression strings`;
        for (const [i, pattern] of p.exhaustedPatterns.entries()) {
          try { new RegExp(pattern, "i"); }
          catch { return `providers.${name}.exhaustedPatterns[${i}] is not a valid regular expression`; }
        }
      }
    }
  }
  if (memory !== undefined) {
    if (!record(memory)) return "memory must be { reserveMb?, perChildMb? }";
    for (const key of ["reserveMb", "perChildMb"]) if (memory[key] !== undefined && !count(memory[key])) return `memory.${key} must be a nonnegative number`;
  }
  if (limits !== undefined) {
    if (!record(limits)) return "limits must be { memoryMb?, maxProcesses?, cpuPercent?, graceMs?, strict? }";
    for (const key of Object.keys(limits)) {
      if (!["memoryMb", "maxProcesses", "cpuPercent", "graceMs", "strict"].includes(key))
        return `limits.${key} is not a limits key (memoryMb, maxProcesses, cpuPercent, graceMs, strict)`;
    }
    for (const key of ["memoryMb", "cpuPercent"]) {
      if (limits[key] !== undefined && !(count(limits[key]) && Number(limits[key]) > 0))
        return `limits.${key} must be a positive number`;
    }
    if (limits.maxProcesses !== undefined && (!Number.isSafeInteger(limits.maxProcesses) || Number(limits.maxProcesses) < 1))
      return "limits.maxProcesses must be a positive integer";
    if (limits.graceMs !== undefined && !count(limits.graceMs))
      return "limits.graceMs must be a nonnegative number";
    if (limits.strict !== undefined && typeof limits.strict !== "boolean")
      return "limits.strict must be a boolean";
  }
  if (k !== undefined) {
    if (!record(k)) return "k must map K-parameters to numbers";
    for (const [key, v] of Object.entries(k)) {
      if (!K.includes(key)) return `k.${key} is not a K-parameter (${K.join(", ")})`;
      if (key === "resumeSpillMs") {
        if (v !== null && !(typeof v === "number" && Number.isFinite(v))) return "k.resumeSpillMs must be a finite number of milliseconds or null";
        continue;
      }
      if (!count(v) || (key !== "lossBound" && key !== "spawnBudget" && v === 0)) return `k.${key} must be a positive number`;
    }
  }
}

/** Parse config.json; a missing file is the empty config. A JSON error throws. */
export async function readConfig(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
}

/** Record the settings in effect unless the ledger already ends on the same ones (a restart with an unchanged file).
 *  After a rejection they are recorded again: that confirms the file is back to settings in effect. */
export async function recordConfig(orch: JournalHandle, config: OrchestratorConfig): Promise<string> {
  const hash = configHash(config), last = orch.entries().findLast(e => e.type === "config" || e.type === "config-rejected");
  if (last?.type !== "config" || last.hash !== hash) await orch.append("config", { hash, config: orchestratorSettings(config) });
  return hash;
}

/** Replace the contents of the shared config object; readers hold the object, not a copy. */
function applyInPlace(target: OrchestratorConfig, next: OrchestratorConfig) {
  const t = target as Record<string, unknown>;
  for (const key of KEYS) delete t[key];
  Object.assign(t, orchestratorSettings(next));
}

/** Identity of the file's current version (taken before a read, so a change during the read is seen next time). */
/** The version of config.json: its content. File times are too coarse to tell two quick writes of the same size apart
 *  (a change could be missed for good), and the file is small enough to read once a second. */
export async function configStamp(path: string): Promise<string> {
  try { return `=${await readFile(path, "utf8")}`; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"; throw error; }
}

/** The settings of a version read by `configStamp`; invalid JSON throws, as `readConfig` does. */
export function stampedConfig(stamp: string): unknown { return stamp === "missing" ? {} : JSON.parse(stamp.slice(1)); }

/** Watch config.json from the version `stamp` (read at start) and apply each valid change in place. */
/** `apply` runs the change where readers cannot observe half of it (the executor's admission section). */
export function watchConfig(options: { path: string; stamp: string; config: OrchestratorConfig; orch: JournalHandle; intervalMs?: number; onApplied?: () => void; apply?: (change: () => Promise<void>) => Promise<void> }): { stop: () => Promise<void>; check: () => Promise<void> } {
  const { path, config, orch } = options;
  let stamp = options.stamp, running: Promise<void> | undefined, rejected: string | undefined, stopped = false;
  const once = async () => {
    const now = await configStamp(path);
    if (now === stamp || stopped) return;
    let raw: unknown;
    // The content compared is the content applied: a second read could see another version than the stamp.
    try { raw = stampedConfig(now); }
    catch (error) {
      // A half-written file reads as invalid JSON: retry on the next change of the file, report it once per version.
      stamp = now;
      const hash = `invalid:${now}`;
      if (rejected !== hash) { rejected = hash; await orch.append("config-rejected", { error: `config.json is not valid JSON: ${(error as Error).message}` }); }
      return;
    }
    stamp = now;
    // Validate the content first: `[]` or `null` project to no settings and must not pass as "unchanged".
    const problem = configProblem(raw), next = orchestratorSettings(raw), hash = configHash(next);
    if (problem) {
      if (rejected !== hash) { rejected = hash; await orch.append("config-rejected", { hash, error: problem }); }
      return;
    }
    rejected = undefined;
    let changed = false;
    await (options.apply ?? (change => change()))(async () => {
      changed = hash !== configHash(config);
      if (changed) applyInPlace(config, next);
      await recordConfig(orch, config); // also confirms a return to the settings in effect after a rejection
    });
    if (changed) options.onApplied?.();
  };
  const check = () => running ??= once().catch(error => console.error(`durable-subagents: config.json check failed: ${String(error)}`)).finally(() => { running = undefined; });
  const timer = setInterval(check, options.intervalMs ?? 1000);
  timer.unref();
  return { stop: async () => { stopped = true; clearInterval(timer); await running; }, check };
}
