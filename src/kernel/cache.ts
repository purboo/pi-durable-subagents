// Rebuildable reader caches: checked payloads, published whole, with no durable authority.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { crc32 } from "./journal.ts";
import { replacePathSync } from "./fsx.ts";

function parseCache(text: string): Record<string, unknown> | undefined {
  try {
    const { checksum, ...record } = JSON.parse(text);
    return checksum === crc32(Buffer.from(JSON.stringify(record))) ? record : undefined;
  } catch { return undefined; }
}

export function readCache(path: string): Record<string, unknown> | undefined {
  try { return parseCache(readFileSync(path, "utf8")); } catch { return undefined; }
}

const isFdLimitError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EMFILE" || code === "ENFILE";
};

export async function readCacheAsync(path: string, options?: { rethrowFdLimit?: boolean }): Promise<Record<string, unknown> | undefined> {
  try { return parseCache(await readFile(path, "utf8")); }
  catch (error) {
    if (options?.rethrowFdLimit && isFdLimitError(error)) throw error;
    return undefined;
  }
}
/** Read a framed binary cache written by writeBinaryCache (`<8-hex-crc>\n<payload>`), or undefined if absent/corrupt. */
export function readBinaryCache(path: string): Buffer | undefined {
  try {
    const raw = readFileSync(path);
    if (raw.length < 9 || raw[8] !== 10) return undefined;
    const payload = raw.subarray(9);
    return raw.subarray(0, 8).toString("ascii") === crc32(payload) ? payload : undefined;
  } catch { return undefined; }
}
/** Atomically publish a framed binary cache; if `authority` is supplied and gone, skip/clean up. */
export function writeBinaryCache(path: string, payload: Uint8Array, authority?: string): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    if (authority && !existsSync(authority)) return;
    mkdirSync(dirname(path), { recursive: true });
    const header = Buffer.from(`${crc32(payload)}\n`, "ascii");
    writeFileSync(tmp, Buffer.concat([header, payload]), { flag: "wx" });
    replacePathSync(tmp, path);
    if (authority && !existsSync(authority)) rmSync(path, { force: true });
  } catch { /* A cache failure only costs another read. */ }
  finally { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } }
}
/** A disappeared journal means pruning won: neither an in-flight reader nor another window recreates its cache. */
export function writeCache(path: string, record: object, journal: string): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    if (!existsSync(journal)) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ ...record, checksum: crc32(Buffer.from(JSON.stringify(record))) }), { flag: "wx" });
    replacePathSync(tmp, path);
    if (!existsSync(journal)) {
      rmSync(path, { force: true });
      // A facts cache has one directory per workflow; remove it only if it is empty.
      try { rmdirSync(dirname(path)); } catch { /* another cache may still live here */ }
    }
  } catch { /* A cache failure only costs another read. */ }
  finally { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } }
}
