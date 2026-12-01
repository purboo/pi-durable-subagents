export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = typeof thinkingLevels[number];
/** `afterMs`: a pool entry that a waiting call may take only after it waited this long for a slot (resolveModel). */
export interface Model { provider?: string; id: string; thinking?: Thinking; afterMs?: number }
/** A pool entry: "provider/id[:thinking]" or a pool name; the object form takes it only after waiting `afterMs`. */
export type PoolEntry = string | { readonly model: string; readonly afterMs?: number };
export type ModelPools = Readonly<Record<string, readonly PoolEntry[]>>;
/** The model without scheduling fields, as recorded and launched. */
export const plainModel = (m: Model): Model => ({ ...(m.provider !== undefined ? { provider: m.provider } : {}), id: m.id, ...(m.thinking ? { thinking: m.thinking } : {}) });

export const sameModel = (a: Pick<Model, "provider" | "id"> | undefined, b: Pick<Model, "provider" | "id"> | undefined): boolean =>
  !!a && !!b && a.provider?.toLowerCase() === b.provider?.toLowerCase() && a.id.toLowerCase() === b.id.toLowerCase();

/** Whether `actual` satisfies a pinned target `expected`: provider and id must match (case-insensitive),
 *  and when `expected.thinking` is specified, `actual.thinking` must match it too. */
export function matchesPinnedModel(actual: Model | undefined, expected: Model | undefined): boolean {
  if (!sameModel(actual, expected)) return false;
  if (expected!.thinking !== undefined) return actual!.thinking?.toLowerCase() === expected!.thinking.toLowerCase();
  return true;
}

/** Whether `model` is excluded by any pattern in `excludeModels`. Supports:
 *  - `"family:<token>"` matching a case-insensitive substring in bare model id
 *  - exact `"provider/bareId:thinking"` or `"provider/bareId"` (case-insensitive; `bareId` may contain `/`)
 *  - exact `"bareId:thinking"` or `"bareId"` (any provider, even when `bareId` contains `/`)
 *  - bare `"provider"` (or `"provider:thinking"`). */
export function modelExcluded(model: Model, excludeModels: readonly string[] | undefined): boolean {
  if (!excludeModels?.length) return false;
  let prov = model.provider?.toLowerCase();
  let bareId = model.id.toLowerCase();
  // Split on the FIRST `/` when provider was not already separated, preserving any `/` inside bareId.
  if (prov === undefined) {
    const slash = bareId.indexOf("/");
    if (slash > 0 && slash < bareId.length - 1) {
      prov = bareId.slice(0, slash);
      bareId = bareId.slice(slash + 1);
    }
  }
  const thinking = model.thinking?.toLowerCase();
  const full = prov ? `${prov}/${bareId}` : bareId;
  for (const raw of excludeModels) {
    const pat = raw.trim().toLowerCase();
    if (!pat) continue;
    if (pat.startsWith("family:")) {
      const token = pat.slice("family:".length).trim();
      if (token && bareId.includes(token)) return true;
      continue;
    }
    let patBase = pat;
    let patThinking: string | undefined;
    const colon = patBase.lastIndexOf(":");
    if (colon >= 0) {
      const suffix = patBase.slice(colon + 1);
      if ((thinkingLevels as readonly string[]).includes(suffix)) {
        patThinking = suffix;
        patBase = patBase.slice(0, colon);
      }
    }
    if (!patBase) continue;
    const thinkingMatches = patThinking === undefined || thinking === patThinking;
    if (!thinkingMatches) continue;
    if (prov && patBase === full) return true;
    if (bareId && patBase === bareId) return true;
    if (prov && !patBase.includes("/") && patBase === prov) return true;
  }
  return false;
}

/** Resolve CLI spelling within the selected provider, using pi's alias-before-dated ordering. */
export function catalogModel<T extends { provider: string; id: string; name?: string }>(selected: Model, catalog: readonly T[]): T | undefined {
  const models = catalog.filter(m => m.provider.toLowerCase() === selected.provider?.toLowerCase());
  const exact = models.find(m => sameModel(m, selected));
  if (exact) return exact;
  const name = selected.id.toLowerCase();
  const matches = models.filter(m => m.id.toLowerCase().includes(name) || m.name?.toLowerCase().includes(name));
  const aliases = matches.filter(m => !/-\d{8}$/.test(m.id));
  return (aliases.length ? aliases : matches).sort((a, b) => b.id.localeCompare(a.id))[0];
}

/** P35: Parse Pi model identifiers, preserving colons that are not thinking suffixes. */
export function parseModel(value: string): Model {
  let id = value.trim();
  if (!id || /\s/.test(id)) throw new Error(`Invalid model: ${value}`);
  const suffix = id.slice(id.lastIndexOf(":") + 1);
  const thinking = id.includes(":") && thinkingLevels.includes(suffix as Thinking) ? suffix as Thinking : undefined;
  if (thinking) id = id.slice(0, -(thinking.length + 1));
  const slash = id.indexOf("/");
  if (!id || slash === 0 || slash === id.length - 1) throw new Error(`Invalid model: ${value}`);
  return { ...(slash < 0 ? {} : { provider: id.slice(0, slash) }), id: slash < 0 ? id : id.slice(slash + 1), ...(thinking ? { thinking } : {}) };
}

/** P11, P35: Resolve a pool into ordered candidates without making an unrecorded selection. An object entry's
 *  `afterMs` applies to every model it expands to; nested ones keep the larger value. */
export function resolveModel(value: string, pools: ModelPools = {}): Model[] {
  const expand = (name: string, seen: Set<string>, after: number): Model[] => {
    if (!Object.hasOwn(pools, name)) { const m = parseModel(name); return [after > 0 ? { ...m, afterMs: after } : m]; }
    if (seen.has(name)) throw new Error(`Cyclic model pool: ${name}`);
    const entries = pools[name]!;
    if (!entries.length) throw new Error(`Empty model pool: ${name}`);
    return entries.flatMap(entry => typeof entry === "string" ? expand(entry, new Set([...seen, name]), after)
      : expand(entry.model, new Set([...seen, name]), Math.max(after, entry.afterMs ?? 0)));
  };
  return expand(value.trim(), new Set(), 0);
}
