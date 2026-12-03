// GCS uploads — the driver's own integrity check FAILS CLOSED. The driver writes with `validation: false` (the SDK's
// validation deletes through a File without a generation) and compares the crc32c of the bytes it sent with the
// provider's crc32c of the stored object. A stored object whose checksum the provider does not report — neither in
// the upload response nor, when that response carries no generation, in the HEAD that proves the write — is an
// UNPROVEN upload: STORAGE_INTEGRITY / UPLOAD_CHECKSUM_UNPROVEN, and only this write's own, proven generation is
// removed (never a bare delete), exactly as for a mismatch. The SDK's own validation failed closed the same way.
// Real GcsStorageDriver over the generation-aware fake SDK (helpers/fake-gcs-sdk.ts); no network, no DB. The
// real-SDK proof is b25-gcs-upload-validation.test.ts ("uploadnocrc" / "uploadcorrupt").
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GcsStorageDriver } from "../src/storage/gcs-driver.js";
import { StorageError } from "../src/storage/contract.js";
import { FakeBucketStore, fakeGcsClient } from "./helpers/fake-gcs-sdk.js";

const key = () => `tenants/1/documents/${randomUUID()}`;
async function rejection(p: Promise<unknown>): Promise<StorageError | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as StorageError;
  }
}
function setup() {
  const store = new FakeBucketStore();
  return { store, driver: new GcsStorageDriver(fakeGcsClient(store), "fake-bucket") };
}

describe("GCS upload checksum — fail closed when the provider reports none", () => {
  it("a provider-reported crc32c that matches: the put succeeds and nothing is deleted", async () => {
    const { store, driver } = setup();
    const k = key();
    const put = await driver.put(k, randomBytes(4096), { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row-1" });
    expect(put.generation).toBe(store.objects.get(k)!.generation);
    expect(store.deleteCalls).toEqual([]);
  });

  it("the upload response reports no crc32c: STORAGE_INTEGRITY / UPLOAD_CHECKSUM_UNPROVEN; exactly one delete, at this write's exact generation; the object is gone", async () => {
    const { store, driver } = setup();
    const k = key();
    store.omitCrc32c = (name) => name === k;
    const err = await rejection(driver.put(k, randomBytes(4096), { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row-1" }));
    expect(err).toBeInstanceOf(StorageError);
    expect(err?.code).toBe("STORAGE_INTEGRITY");
    expect(err?.reason).toBe("UPLOAD_CHECKSUM_UNPROVEN");
    expect(store.deleteCalls).toHaveLength(1);
    expect(store.deleteCalls[0].name).toBe(k);
    expect(typeof store.deleteCalls[0].opts?.ifGenerationMatch).toBe("string");
    expect(store.deleteCalls[0].opts?.ifGenerationMatch).toBe(store.gen.toString()); // the generation this write created
    expect(store.objects.has(k)).toBe(false);
  });

  it("no generation in the upload response and no crc32c in the proving HEAD either: unproven, deleted at the HEAD-proven generation only", async () => {
    const { store, driver } = setup();
    const k = key();
    store.failWrite = (name) => (name === k ? "no-generation" : null);
    store.omitCrc32c = (name) => name === k;
    const err = await rejection(driver.put(k, randomBytes(2048), { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row-2" }));
    expect(err?.code).toBe("STORAGE_INTEGRITY");
    expect(err?.reason).toBe("UPLOAD_CHECKSUM_UNPROVEN");
    expect(store.deleteCalls.map((c) => c.opts?.ifGenerationMatch)).toEqual([store.gen.toString()]);
    expect(store.objects.has(k)).toBe(false);
  });

  it("no generation in the upload response, but the proving HEAD reports the stored crc32c: compared there, the put succeeds", async () => {
    const { store, driver } = setup();
    const k = key();
    store.failWrite = (name) => (name === k ? "no-generation" : null);
    const put = await driver.put(k, randomBytes(2048), { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row-3" });
    expect(put.generation).toBe(store.objects.get(k)!.generation);
    expect(store.deleteCalls).toEqual([]);
  });

  it("the stored bytes differ from the bytes sent (the HEAD-reported crc32c disagrees): UPLOAD_CHECKSUM_MISMATCH, deleted at its exact generation only", async () => {
    const { store, driver } = setup();
    const k = key();
    store.failWrite = (name) => (name === k ? "no-generation" : null);
    store.afterCommit = (name, o) => {
      if (name === k) o.bytes = Buffer.concat([o.bytes.subarray(1), Buffer.from([0])]); // the provider stored something else
    };
    const err = await rejection(driver.put(k, randomBytes(2048), { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row-4" }));
    expect(err?.reason).toBe("UPLOAD_CHECKSUM_MISMATCH");
    expect(store.deleteCalls.map((c) => c.opts?.ifGenerationMatch)).toEqual([store.gen.toString()]);
  });
});
