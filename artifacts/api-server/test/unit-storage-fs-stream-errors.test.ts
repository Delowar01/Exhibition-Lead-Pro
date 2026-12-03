// Filesystem driver — a decryption failure that reaches the read stream BEFORE its consumer has attached is never
// thrown at the process. The fs driver is the primary on the hosted stack; routes/files.ts used to await its
// file-name lookup between opening an object and pipeline(), and the stream's only 'error' listener until then was
// the internal one of dec.pipe(out), which re-emits an error nobody else listens to. A tampered or truncated object,
// or a wrong OBJECT_STORAGE_ENCRYPTION_KEY, then terminated the API process on a document / export / report
// download. Each case captures uncaught exceptions while the stream fails unattended, requires none, then requires
// that the consumer attaching afterwards receives the sanitized error and never a clean end. Throwaway root under
// the OS temp directory; no server, no DB.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsStorageDriver } from "../src/storage/fs-driver.js";
import type { StorageError } from "../src/storage/contract.js";
import { tenantKey } from "../src/storage/keys.js";
import { uncaughtDuring } from "./helpers/uncaught.js";

const KEY = randomBytes(32);
const PLAIN = Buffer.from("id,name\n".repeat(600)); // several 1 KiB frames
let base: string;
let driver: FsStorageDriver;
const filePath = (key: string) => path.join(base, ...key.split("/"));

beforeAll(async () => {
  base = mkdtempSync(path.join(os.tmpdir(), "lcp-fs-stream-errors-"));
  driver = new FsStorageDriver({ root: base, key: KEY, chunkSize: 1024 });
  await driver.init();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

async function stored(): Promise<string> {
  const key = tenantKey("document", 1, randomUUID());
  await driver.put(key, PLAIN, { contentType: "text/csv", maxBytes: 1 << 20 });
  return key;
}
/** Wait (bounded) until the unattended stream has failed on its own. */
async function untilDestroyed(s: Readable, boundMs = 3000): Promise<void> {
  const t = Date.now();
  while (!s.destroyed && Date.now() - t < boundMs) await new Promise((r) => setTimeout(r, 5));
}
async function consume(s: Readable) {
  let bytes = 0;
  let finished = false;
  const sink = new Writable({ write(c, _e, cb) { bytes += c.length; cb(); }, final(cb) { finished = true; cb(); } });
  try {
    await pipeline(s, sink);
    return { bytes, finished, error: null as StorageError | null };
  } catch (err) {
    return { bytes, finished, error: err as StorageError };
  }
}
/** Open the object, let it fail with nobody attached (the gap routes/files.ts used to leave), then attach. */
async function openUnattended(d: FsStorageDriver, key: string) {
  let stream!: Readable;
  const escaped = await uncaughtDuring(async () => {
    stream = (await d.getStream(key, { maxBytes: 1 << 20 })).stream;
    await untilDestroyed(stream);
  });
  return { escaped, stream };
}

describe("fs driver — failures before the consumer attaches are never thrown at the process", () => {
  it("a tampered object (first data frame altered): nothing escapes; the late consumer receives STORAGE_CORRUPT and no clean end", async () => {
    const key = await stored();
    const bytes = readFileSync(filePath(key));
    const headerLen = bytes.readUInt16BE(5);
    bytes[7 + headerLen + 4] ^= 0xff; // first ciphertext byte of the first frame
    writeFileSync(filePath(key), bytes);
    const { escaped, stream } = await openUnattended(driver, key);
    expect(escaped).toEqual([]);
    expect(stream.destroyed).toBe(true);
    const seen = await consume(stream);
    expect(seen.error?.code).toBe("STORAGE_CORRUPT");
    expect(seen.finished).toBe(false);
  });

  it("a wrong encryption key: nothing escapes; the late consumer receives STORAGE_WRONG_KEY and no clean end", async () => {
    const key = await stored();
    const wrong = new FsStorageDriver({ root: base, key: randomBytes(32), chunkSize: 1024 });
    const { escaped, stream } = await openUnattended(wrong, key);
    expect(escaped).toEqual([]);
    const seen = await consume(stream);
    expect(seen.error?.code).toBe("STORAGE_WRONG_KEY");
    expect(seen.bytes).toBe(0);
    expect(seen.finished).toBe(false);
  });

  it("a truncated object (authenticated final frame cut off): nothing escapes; the late consumer receives STORAGE_CORRUPT after the authenticated frames, never a clean end", async () => {
    const key = await stored();
    truncateSync(filePath(key), statSync(filePath(key)).size - 10);
    const { escaped, stream } = await openUnattended(driver, key);
    expect(escaped).toEqual([]);
    const seen = await consume(stream);
    expect(seen.error?.code).toBe("STORAGE_CORRUPT");
    expect(seen.finished).toBe(false);
  });

  it("a healthy object consumed after the same wait is unchanged: exact bytes and a clean end", async () => {
    const key = await stored();
    let stream!: Readable;
    const escaped = await uncaughtDuring(async () => {
      stream = (await driver.getStream(key, { maxBytes: 1 << 20 })).stream;
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(escaped).toEqual([]);
    const chunks: Buffer[] = [];
    await pipeline(stream, new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } }));
    expect(Buffer.concat(chunks).equals(PLAIN)).toBe(true);
  });
});
