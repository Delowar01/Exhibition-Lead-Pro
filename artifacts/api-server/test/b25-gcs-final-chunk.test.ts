// GCS-served copies without a stored size / digest — the final chunk is released only after the provider stream has
// ended cleanly. The SDK validates a download (crc32c / md5 against x-goog-hash) only after its LAST byte; before
// this, a row without stored digests (pre-B25 legacy rows, rows migrate-storage --copy registered and has not copied
// yet) streamed the raw provider stream, so a corrupted copy reached the HTTP client complete — every Content-Length
// byte and a clean end — and the failure arrived after the response was done. Now every bucket copy passes through
// the VerifyingStream (null expectations for such rows), which holds back one chunk: the failure always truncates.
// Same harness as b25c2-integrity.test.ts: in-memory drivers, the real storage_objects table (DATABASE_URL), no
// server, no Google.
import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, storageObjectsTable } from "@workspace/db";
import { config } from "../src/config.js";
import { StorageError, type GetOptions, type ObjectStream } from "../src/storage/contract.js";
import { MemoryStorageDriver } from "../src/storage/memory-driver.js";
import { __resetStorageRegistryForTests, __setDriversForTests } from "../src/storage/registry.js";
import { __resetStorageCountersForTests, storageCounters } from "../src/storage/metrics.js";
import * as repo from "../src/repositories/storage-objects.repository.js";
import * as storage from "../src/services/storage.service.js";

const COMPANY = 9_100_000 + Math.floor(Math.random() * 400_000);
const os = config.objectStorage as unknown as { driver: string; bucketId: string; privateObjectDir: string; legacyFallback: boolean; mirror: boolean; legacyDelete: boolean };
const original = { ...os };
const CHUNK = 16 * 1024;

/** A bucket stand-in whose downloads deliver every chunk and then fail the way the SDK's late validation does. */
class LateFailingBucket extends MemoryStorageDriver {
  corrupt = new Set<string>();
  override async getStream(key: string, opts: GetOptions = {}): Promise<ObjectStream> {
    const opened = await super.getStream(key, opts);
    if (!this.corrupt.has(key)) return opened;
    const bytes = this.objects.get(key)!.bytes;
    const chunks = Array.from({ length: Math.ceil(bytes.length / CHUNK) }, (_, i) => Buffer.from(bytes.subarray(i * CHUNK, (i + 1) * CHUNK)));
    const stream = new Readable({ read() {} });
    let i = 0;
    const next = () => {
      if (i < chunks.length) {
        stream.push(chunks[i++]);
        setImmediate(next);
      } else {
        stream.destroy(new StorageError("STORAGE_INTEGRITY", undefined, undefined, "PROVIDER_CHECKSUM_MISMATCH"));
      }
    };
    setImmediate(next);
    stream.on("error", () => undefined); // owned like the real driver's stream
    return { ...opened, stream };
  }
}

let gcs: LateFailingBucket;
function collect(stream: Readable): Promise<{ bytes: Buffer; error: unknown }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    stream.once("error", (error) => resolve({ bytes: Buffer.concat(chunks), error }));
    stream.once("end", () => resolve({ bytes: Buffer.concat(chunks), error: null }));
  });
}
async function legacyRow(bytes: Buffer, sizeBytes: number | null) {
  const legacyKey = `gs://fake-bucket/.private/uploads/${randomUUID()}`;
  await gcs.put(legacyKey, bytes, { contentType: "text/csv", maxBytes: 1 << 22 });
  const id = randomUUID();
  await repo.insert({ id, companyId: COMPANY, kind: "export", reference: `/objects/uploads/${legacyKey.split("/").pop()}`, storageKey: `tenants/${COMPANY}/exports/${id}`, driver: "gcs", legacyKey, contentType: "text/csv", sizeBytes, sha256: null, state: "active" });
  return { row: (await repo.findById(id))!, legacyKey };
}

beforeAll(() => {
  os.bucketId = "fake-bucket";
  os.privateObjectDir = "/fake-bucket/.private";
  os.legacyDelete = false;
});
afterAll(async () => {
  Object.assign(os, original);
  __resetStorageRegistryForTests();
  await db.delete(storageObjectsTable).where(eq(storageObjectsTable.companyId, COMPANY));
});
beforeEach(() => {
  __resetStorageRegistryForTests();
  __resetStorageCountersForTests();
  gcs = new LateFailingBucket({ looseKeys: true, kind: "gcs" });
  os.driver = "gcs";
  os.mirror = false;
  os.legacyFallback = false;
  __setDriversForTests({ primary: gcs, legacy: gcs });
});

describe("GCS-served copies: the final chunk waits for the provider's own validation", () => {
  it("a row with NO stored size or digest whose download fails after its last byte: the consumer never receives the final chunk — a truncated transfer ending in STORAGE_INTEGRITY, counted", async () => {
    const bytes = randomBytes(5 * CHUNK);
    const { row, legacyKey } = await legacyRow(bytes, null);
    gcs.corrupt.add(legacyKey);
    const out = await collect((await storage.openObject(row)).stream);
    expect((out.error as StorageError)?.code).toBe("STORAGE_INTEGRITY");
    expect((out.error as StorageError)?.reason).toBe("PROVIDER_CHECKSUM_MISMATCH");
    expect(out.bytes.length).toBe(bytes.length - CHUNK); // everything but the final chunk
    expect(storageCounters().integrityFailures).toBe(1);
  });

  it("a single-chunk object of such a row delivers nothing at all before the failure", async () => {
    const bytes = randomBytes(300);
    const { row, legacyKey } = await legacyRow(bytes, null);
    gcs.corrupt.add(legacyKey);
    const out = await collect((await storage.openObject(row)).stream);
    expect((out.error as StorageError)?.code).toBe("STORAGE_INTEGRITY");
    expect(out.bytes.length).toBe(0);
  });

  it("the same row healthy: exact bytes and a clean end (also through the bounded full read)", async () => {
    const bytes = randomBytes(5 * CHUNK + 123);
    const { row } = await legacyRow(bytes, null);
    const out = await collect((await storage.openObject(row)).stream);
    expect(out.error).toBeNull();
    expect(out.bytes.equals(bytes)).toBe(true);
  });

  it("a row with a stored size only (lazily registered pre-B25 object): unchanged — truncated on the late failure", async () => {
    const bytes = randomBytes(3 * CHUNK);
    const { row, legacyKey } = await legacyRow(bytes, bytes.length);
    gcs.corrupt.add(legacyKey);
    const out = await collect((await storage.openObject(row)).stream);
    expect((out.error as StorageError)?.code).toBe("STORAGE_INTEGRITY");
    expect(out.bytes.length).toBeLessThan(bytes.length);
  });
});
