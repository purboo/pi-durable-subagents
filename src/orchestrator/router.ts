// External stateless router & backpressure adapter (pure Node built-ins; zero pi package imports).
import { spawn } from "node:child_process";
import { matchesPinnedModel, modelExcluded, parseModel, plainModel, sameModel, type Model, type Thinking } from "../compat/model.ts";
import type { RouterConfig } from "./contract.ts";

export interface RouterRequest {
  v: 1;
  callId: string;
  sessionId: string;
  target?: string;
  role: string;
  currentModel?: string;
  pinned: boolean;
  contextTokens: number;
  excludeModels: string[];
  reason: "start" | "resume" | "failover";
  metadata: Record<string, string>;
}

export interface RouterQueryOptions {
  /** Agent default thinking level applied by pi-args.ts when candidate omits `:thinking`. */
  defaultThinking?: Thinking;
  /** Recorded session model when resuming an existing session. */
  sessionModel?: Model;
  /** Recorded session thinking level when resuming an existing session. */
  sessionThinking?: Thinking;
  /** True for a fresh fork that has not run its own segment yet. */
  freshFork?: boolean;
  /** True when launching in exact mode (uses capture thinking rather than agent default). */
  exact?: boolean;
  /** Captured thinking level for exact mode. */
  exactThinking?: Thinking;
}

export type RouterDecision =
  | { action: "proceed"; model: Model; env?: Record<string, string>; reason?: string }
  | { action: "wait"; retryAfterMs: number; reason: string }
  | { action: "refuse"; reason: string }
  | { action: "local"; reason?: string };

export type RouterOutcomeReasonCode = "ok" | "quota_exhausted" | "rate_limited" | "child_error";

export interface RouterOutcome {
  v: 1;
  callId: string;
  sessionId?: string;
  model?: string;
  provider?: string;
  outcome: "ok" | "exhausted" | "rate_limited";
  reasonCode?: RouterOutcomeReasonCode;
}

const DEFAULT_TIMEOUT_MS = 2000;
const OUTCOME_TIMEOUT_MS = 1500;
const MIN_WAIT_MS = 250;
const MAX_WAIT_MS = 60_000;
const DEFAULT_WAIT_MS = 3000;
const MAX_STDERR_BYTES = 4096;

/** Strict upper bound on bytes read from an HTTP or command router response (1 MiB). */
export const MAX_ROUTER_RESPONSE_BYTES = 1024 * 1024;

/** Built-in allowlist of safe environment variable names an external router may pass through to child processes.
 *  Additional exact names or `<PREFIX>_*` patterns may be opted into via `router.allowEnv`.
 *  All `DSA_*` and critical runtime/loader variables are unconditionally rejected. */
export const SAFE_ROUTER_ENV_KEY = /^(?:PI_ROUTER_[A-Za-z0-9_]+|OPENAI_BASE_URL|ANTHROPIC_BASE_URL)$/;

/** Environment variables an external router is never allowed to set, even if configured in `router.allowEnv`. */
export const FORBIDDEN_ROUTER_ENV_KEY = /^(?:DSA_|LD_|DYLD_|PATH$|PATHEXT$|COMSPEC$|SYSTEMROOT$|WINDIR$|SYSTEMDRIVE$|SHELL$|HOME$|USERPROFILE$|NODE_OPTIONS$|NODE_PATH$|BASH_ENV$|ENV$|IFS$)/i;

const VALID_ENV_EXACT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_ENV_PREFIX = /^[A-Za-z_][A-Za-z0-9_]+_\*$/;

/** Validate one entry of `router.allowEnv` (exact env var name or `<PREFIX>_*` prefix wildcard, never forbidden). */
export function routerAllowEnvEntryProblem(entry: unknown): string | undefined {
  if (typeof entry !== "string" || !entry) return "must be a non-empty env var name or <PREFIX>_* pattern";
  if (entry.endsWith("*")) {
    if (!VALID_ENV_PREFIX.test(entry)) return `${JSON.stringify(entry)} must be an exact env var name or a <PREFIX>_* wildcard (at least 2 chars before _*)`;
    if (FORBIDDEN_ROUTER_ENV_KEY.test(entry.slice(0, -1))) return `${JSON.stringify(entry)} is not allowed in router.allowEnv`;
    return undefined;
  }
  if (!VALID_ENV_EXACT.test(entry)) return `${JSON.stringify(entry)} must be a valid env var name or <PREFIX>_* pattern`;
  if (FORBIDDEN_ROUTER_ENV_KEY.test(entry)) return `${JSON.stringify(entry)} is not allowed in router.allowEnv`;
  return undefined;
}

function matchesAllowEnv(key: string, allowEnv?: readonly string[]): boolean {
  if (!Array.isArray(allowEnv) || !allowEnv.length) return false;
  for (const pattern of allowEnv) {
    if (typeof pattern !== "string") continue;
    if (pattern.endsWith("*")) {
      if (!VALID_ENV_PREFIX.test(pattern)) continue;
      const prefix = pattern.slice(0, -1);
      if (key.startsWith(prefix) && key.length > prefix.length) return true;
    } else if (VALID_ENV_EXACT.test(pattern) && key === pattern) {
      return true;
    }
  }
  return false;
}

/** Keep only allowlisted string entries from router-supplied env (unconditionally rejecting `DSA_*` and critical runtime/loader vars). */
export function filterRouterEnv(raw: unknown, allowEnv?: readonly string[]): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string" || !VALID_ENV_EXACT.test(k) || FORBIDDEN_ROUTER_ENV_KEY.test(k)) continue;
    if (SAFE_ROUTER_ENV_KEY.test(k) || matchesAllowEnv(k, allowEnv)) {
      out[k] = v;
      count++;
    }
  }
  return count ? out : undefined;
}

function formatModelText(m: Model): string {
  const base = m.provider ? `${m.provider}/${m.id}` : m.id;
  return m.thinking ? `${base}:${m.thinking}` : base;
}

function clampWait(ms: unknown, fallback = DEFAULT_WAIT_MS): number {
  const n = typeof ms === "number" && Number.isFinite(ms) ? Math.round(ms) : fallback;
  return Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, n));
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return clampWait(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return clampWait(date - Date.now());
  return undefined;
}

function buildHeaders(cfg: RouterConfig, opts: { tokenEnv?: string; overrideAuth?: boolean } = {}): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (cfg.headers) {
    for (const [k, v] of Object.entries(cfg.headers)) headers[k] = v;
  }
  if (opts.overrideAuth) {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === "authorization") delete headers[k];
    }
  }
  const tokenEnv = opts.tokenEnv ?? cfg.tokenEnv;
  if (tokenEnv) {
    const token = process.env[tokenEnv];
    if (token) {
      const existingAuthKey = Object.keys(headers).find(k => k.toLowerCase() === "authorization");
      if (opts.overrideAuth || !existingAuthKey) headers.authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

function onRouterError(cfg: RouterConfig, detail: string): RouterDecision {
  const clipped = detail.slice(0, 200);
  const mode = cfg.onError ?? "wait";
  if (mode === "local") return { action: "local", reason: `router unavailable: ${clipped}` };
  if (mode === "fail") return { action: "refuse", reason: `router unavailable: ${clipped}` };
  return { action: "wait", retryAfterMs: DEFAULT_WAIT_MS, reason: `router unavailable: ${clipped}` };
}

function effectiveProceedModel(parsed: Model, opts?: RouterQueryOptions): Model {
  if (!opts) return parsed;
  const canContinue = !opts.freshFork && !!opts.sessionModel && sameModel(parsed, opts.sessionModel)
    && (!parsed.thinking || parsed.thinking === opts.sessionThinking);
  const inheritedSessionThinking = !opts.freshFork ? opts.sessionThinking : undefined;
  const thinking = opts.exact
    ? (parsed.thinking ?? opts.exactThinking)
    : canContinue
      ? (parsed.thinking ?? opts.sessionThinking ?? opts.defaultThinking)
      : (parsed.thinking ?? opts.defaultThinking ?? inheritedSessionThinking);
  return thinking && !parsed.thinking ? { ...parsed, thinking } : parsed;
}

function validateProceed(modelText: unknown, rawEnv: unknown, reason: unknown, req: RouterRequest, cfg: RouterConfig, opts?: RouterQueryOptions): RouterDecision {
  if (typeof modelText !== "string" || !modelText.trim()) return onRouterError(cfg, "router proceed response missing model");
  let parsed: Model;
  try { parsed = plainModel(parseModel(modelText)); }
  catch (error) { return onRouterError(cfg, `router returned invalid model ${JSON.stringify(modelText)}: ${error instanceof Error ? error.message : String(error)}`); }
  if (!parsed.provider || !parsed.id) {
    return onRouterError(cfg, `router must return a qualified "provider/id[:thinking]" model, got ${JSON.stringify(modelText)}`);
  }
  const effective = effectiveProceedModel(parsed, opts);
  if (modelExcluded(effective, req.excludeModels)) {
    return { action: "refuse", reason: `model-unavailable: router selected excluded model ${formatModelText(effective)}` };
  }
  if (req.pinned && req.currentModel) {
    let expected: Model | undefined;
    try { expected = parseModel(req.currentModel); } catch { expected = undefined; }
    if (expected && !matchesPinnedModel(parsed, expected)) {
      return { action: "refuse", reason: `model-unavailable: router mutated pinned model (${formatModelText(expected)} -> ${formatModelText(parsed)})` };
    }
  }
  const env = filterRouterEnv(rawEnv, cfg.allowEnv);
  return {
    action: "proceed",
    model: parsed,
    ...(env ? { env } : {}),
    ...(typeof reason === "string" && reason.trim() ? { reason: reason.trim().slice(0, 200) } : {}),
  };
}

function interpretBody(body: unknown, req: RouterRequest, cfg: RouterConfig, opts?: RouterQueryOptions): RouterDecision {
  if (!body || typeof body !== "object" || Array.isArray(body)) return onRouterError(cfg, "router response must be a JSON object");
  const obj = body as Record<string, unknown>;
  const rawAction = typeof obj.action === "string" ? obj.action : undefined;
  const rawDecision = typeof obj.decision === "string" ? obj.decision : undefined;
  if (rawAction !== undefined && rawDecision !== undefined && rawAction !== rawDecision) {
    return onRouterError(cfg, `conflicting router response action (${rawAction}) and decision (${rawDecision})`);
  }
  const verb = rawAction ?? rawDecision;
  if (verb === "proceed" || (verb === undefined && typeof obj.model === "string")) {
    return validateProceed(obj.model, obj.env, obj.reason, req, cfg, opts);
  }
  // Explicit backpressure: strictly separated from adapter/transport errors (never turned into local fallback by onError).
  if (verb === "wait" || (verb === undefined && (typeof obj.waitMs === "number" || typeof obj.retryAfterMs === "number"))) {
    const ms = clampWait(obj.retryAfterMs ?? obj.waitMs);
    const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim().slice(0, 200) : "backpressure";
    return { action: "wait", retryAfterMs: ms, reason };
  }
  if (verb === "refuse" || verb === "reject" || verb === "fail") {
    const detail = typeof obj.error === "string" && obj.error.trim() ? obj.error.trim()
      : typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim() : "refused";
    return { action: "refuse", reason: `model-unavailable: router refused (${detail.slice(0, 200)})` };
  }
  if (verb === "local") {
    return { action: "local", ...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: obj.reason.trim().slice(0, 200) } : {}) };
  }
  return onRouterError(cfg, `unrecognized router response action: ${String(verb ?? "(none)")}`);
}

async function readBoundedBody(res: Response, maxBytes: number, signal?: AbortSignal): Promise<{ text: string } | { overflow: true } | { aborted: true } | { error: string }> {
  const cl = res.headers.get("content-length");
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return { overflow: true };
  }
  if (!res.body) return { text: "" };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { overflow: true };
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (signal?.aborted) return { aborted: true };
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return { text: Buffer.concat(chunks, total).toString("utf8") };
}

async function queryHttp(cfg: RouterConfig, req: RouterRequest, signal?: AbortSignal, opts?: RouterQueryOptions): Promise<RouterDecision> {
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let res: Response;
  try {
    res = await fetch(cfg.url!, {
      method: "POST",
      headers: buildHeaders(cfg),
      body: JSON.stringify(req),
      signal: combined,
    });
  } catch (error) {
    if (signal?.aborted) return { action: "wait", retryAfterMs: MIN_WAIT_MS, reason: "interrupted" };
    return onRouterError(cfg, error instanceof Error ? error.message : String(error));
  }
  const body = await readBoundedBody(res, MAX_ROUTER_RESPONSE_BYTES, signal);
  if ("aborted" in body) return { action: "wait", retryAfterMs: MIN_WAIT_MS, reason: "interrupted" };
  // Determine mandatory status semantics BEFORE body error/overflow fallback so 429/409 can NEVER degrade to onError:"local".
  if (res.status === 429) {
    let obj: Record<string, unknown> | undefined;
    if ("text" in body && body.text.trim()) {
      try {
        const parsed = JSON.parse(body.text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
      } catch { /* body is advisory only */ }
    }
    const ms = parseRetryAfter(res.headers.get("retry-after")) ?? clampWait(obj?.retryAfterMs ?? obj?.waitMs);
    const reason = typeof obj?.reason === "string" && obj.reason.trim() ? obj.reason.trim().slice(0, 200)
      : typeof obj?.error === "string" && obj.error.trim() ? obj.error.trim().slice(0, 200) : "rate limited (429)";
    return { action: "wait", retryAfterMs: ms, reason };
  }
  if (res.status === 409) {
    let obj: Record<string, unknown> | undefined;
    const text = "text" in body ? body.text : "";
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
      } catch { /* body is advisory only */ }
    }
    const detail = typeof obj?.error === "string" && obj.error.trim() ? obj.error.trim()
      : typeof obj?.reason === "string" && obj.reason.trim() ? obj.reason.trim()
      : text.trim() || "conflict (409)";
    return { action: "refuse", reason: `model-unavailable: router refused (${detail.slice(0, 200)})` };
  }
  if ("overflow" in body) return onRouterError(cfg, `router response exceeded ${MAX_ROUTER_RESPONSE_BYTES} bytes`);
  if ("error" in body) return onRouterError(cfg, body.error);
  const text = body.text;
  let parsed: unknown;
  if (text.trim()) {
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  }
  if (res.status === 200) {
    if (parsed === undefined) return onRouterError(cfg, "router returned invalid JSON");
    return interpretBody(parsed, req, cfg, opts);
  }
  return onRouterError(cfg, `HTTP ${res.status}${text.trim() ? `: ${text.trim().slice(0, 120)}` : ""}`);
}

async function queryCommand(cfg: RouterConfig, req: RouterRequest, signal?: AbortSignal, opts?: RouterQueryOptions): Promise<RouterDecision> {
  const [cmd, ...args] = cfg.command!;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<RouterDecision>(resolve => {
    if (signal?.aborted) { resolve({ action: "wait", retryAfterMs: MIN_WAIT_MS, reason: "interrupted" }); return; }
    let settled = false;
    const done = (d: RouterDecision) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(d);
    };
    const detached = process.platform !== "win32";
    const child = spawn(cmd!, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, overflow = false;
    const killTree = () => {
      const pid = child.pid;
      if (pid !== undefined && pid > 0) {
        if (process.platform === "win32") {
          try {
            const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
            killer.on("error", () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
            killer.unref();
          } catch {
            try { child.kill("SIGKILL"); } catch { /* already gone */ }
          }
        } else {
          try { process.kill(-pid, "SIGKILL"); }
          catch {
            try { child.kill("SIGKILL"); } catch { /* already gone */ }
          }
        }
      } else {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
      try { child.stdin.destroy(); } catch { /* ignore */ }
      try { child.stdout.destroy(); } catch { /* ignore */ }
      try { child.stderr.destroy(); } catch { /* ignore */ }
      child.unref();
    };
    const onAbort = () => { killTree(); done({ action: "wait", retryAfterMs: MIN_WAIT_MS, reason: "interrupted" }); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { killTree(); done(onRouterError(cfg, `router command timed out after ${timeoutMs}ms`)); }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_ROUTER_RESPONSE_BYTES) {
        overflow = true;
        killTree();
        done(onRouterError(cfg, "router command stdout exceeded 1 MiB"));
        return;
      }
      stdoutChunks.push(buf);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (settled || stderrBytes >= MAX_STDERR_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const take = buf.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(take);
      stderrBytes += take.length;
    });
    child.on("error", error => { killTree(); done(onRouterError(cfg, error.message)); });
    child.on("close", (code, sig) => {
      if (settled) return;
      if (overflow) return done(onRouterError(cfg, "router command stdout exceeded 1 MiB"));
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
        const detail = stderr || (sig ? `killed by ${sig}` : `exited ${code}`);
        return done(onRouterError(cfg, `router command failed: ${detail}`));
      }
      const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
      let parsed: unknown;
      try { parsed = JSON.parse(stdout); }
      catch (error) { return done(onRouterError(cfg, `router command output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)); }
      done(interpretBody(parsed, req, cfg, opts));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify(req)}\n`);
  });
}

/** Query the configured external router (HTTP or local command). Never throws; maps errors via `cfg.onError`. */
export async function queryRouter(cfg: RouterConfig, req: RouterRequest, signal?: AbortSignal, opts?: RouterQueryOptions): Promise<RouterDecision> {
  if (cfg.url) return queryHttp(cfg, req, signal, opts);
  if (cfg.command?.length) return queryCommand(cfg, req, signal, opts);
  return onRouterError(cfg, "router has neither url nor command");
}

const VALID_REASON_CODES = new Set<RouterOutcomeReasonCode>(["ok", "quota_exhausted", "rate_limited", "child_error"]);

/** Fire-and-forget outcome feedback to `cfg.outcomeUrl`. Sends ONLY structured fields (never raw error or assistant text). Never throws or blocks callers. */
export function reportRouterOutcome(cfg: RouterConfig | undefined, payload: RouterOutcome): void {
  if (!cfg?.outcomeUrl) return;
  const safePayload: RouterOutcome = {
    v: 1,
    callId: String(payload.callId),
    ...(typeof payload.sessionId === "string" && payload.sessionId ? { sessionId: payload.sessionId } : {}),
    ...(typeof payload.model === "string" && payload.model ? { model: payload.model } : {}),
    ...(typeof payload.provider === "string" && payload.provider ? { provider: payload.provider } : {}),
    outcome: payload.outcome,
    ...(payload.reasonCode && VALID_REASON_CODES.has(payload.reasonCode) ? { reasonCode: payload.reasonCode } : {}),
  };
  const headers = buildHeaders(cfg, {
    tokenEnv: cfg.outcomeTokenEnv ?? cfg.tokenEnv,
    overrideAuth: cfg.outcomeTokenEnv !== undefined,
  });
  try {
    void fetch(cfg.outcomeUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(safePayload),
      signal: AbortSignal.timeout(OUTCOME_TIMEOUT_MS),
    }).catch(() => {});
  } catch { /* never throws */ }
}
