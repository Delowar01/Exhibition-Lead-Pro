// GCS uploads — integrity is checked by the DRIVER, never by the SDK's own validation, because on a checksum mismatch
// the SDK deletes the object through a File built without a generation: a bare delete, which Correction 6 rules out
// everywhere. The driver now passes `validation: false`, computes the crc32c of exactly the bytes it sends, compares
// it with the provider's crc32c of the stored object, and on a mismatch removes ONLY its own generation.
//
// Real GcsStorageDriver + real SDK against the loopback stand-in (helpers/gcs-emulator.mjs: simple multipart upload,
// DELETE with the received precondition recorded; "uploadcorrupt" answers with the crc32c of different bytes). In
// process: no crash is at stake here. No credentials, no network beyond 127.0.0.1.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Storage } from "@google-cloud/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GcsStorageDriver } from "../src/storage/gcs-driver.js";
import { StorageError } from "../src/storage/contract.js";

const here = path.dirname(fileURLToPath(import.meta.url));
let emulator: ReturnType<typeof spawn> | null = null;
let port = 0;
let driver: GcsStorageDriver;
const TAG = randomBytes(3).toString("hex");
const key = (behaviour: string) => `tenants/1/documents/${TAG}-${behaviour}-row`;

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const p = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return p;
}
type Stats = { uploads: Record<string, Array<{ ifGenerationMatch: string | null }>>; deletes: Record<string, Array<{ ifGenerationMatch: string | null }>> };
function stats(): Promise<Stats> {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/__emu/stats`, { agent: false }, (res) => { let b = ""; res.setEncoding("utf8"); res.on("data", (d) => (b += d)); res.on("end", () => resolve(JSON.parse(b))); }).on("error", reject);
  });
}

beforeAll(async () => {
  port = await freePort();
  emulator = spawn(process.execPath, [path.join(here, "helpers", "gcs-emulator.mjs")], { env: { ...process.env, EMU_PORT: String(port), EMU_ROW_ID: "row" }, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<string>((resolve, reject) => {
    emulator!.stdout!.once("data", (d) => resolve(String(d).trim()));
    emulator!.once("exit", (c) => reject(new Error(`stand-in exited ${c}`)));
  });
  driver = new GcsStorageDriver(new Storage({ apiEndpoint: `http://127.0.0.1:${port}`, projectId: "x", retryOptions: { maxRetries: 1, retryDelayMultiplier: 1, totalTimeout: 3, maxRetryDelay: 1 } }), "fake-bucket");
}, 20_000);
afterAll(() => {
  emulator?.kill();
});

describe(`GCS uploads — driver-side integrity check, never the SDK's bare delete (real SDK, loopback stand-in; node ${process.versions.node})`, () => {
  it("a healthy upload: published with ifGenerationMatch=0, the exact generation string returned, nothing deleted", async () => {
    const bytes = randomBytes(70 * 1024);
    const put = await driver.put(key("upload-ok"), bytes, { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row" });
    expect(put.sizeBytes).toBe(bytes.length);
    expect(put.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(put.generation).toMatch(/^[1-9]\d*$/);
    const st = await stats();
    expect(st.uploads[key("upload-ok")]).toEqual([{ ifGenerationMatch: "0" }]);
    expect(st.deletes[key("upload-ok")]).toBeUndefined();
  });

  it("the provider's checksum disagrees with the bytes sent: STORAGE_INTEGRITY / UPLOAD_CHECKSUM_MISMATCH, and the only delete is of this write's own generation (exact string) — no bare delete", async () => {
    const bytes = randomBytes(5000);
    const err = await driver.put(key("uploadcorrupt"), bytes, { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row" }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe("STORAGE_INTEGRITY");
    expect((err as StorageError).reason).toBe("UPLOAD_CHECKSUM_MISMATCH");
    const st = await stats();
    const deletes = st.deletes[key("uploadcorrupt")] ?? [];
    expect(deletes).toHaveLength(1);
    expect(deletes[0].ifGenerationMatch).toMatch(/^[1-9]\d*$/); // never null (bare)
    // the object is gone (a second, generation-conditioned delete of the same generation finds nothing)
    await driver.delete(key("uploadcorrupt"), { ifGeneration: deletes[0].ifGenerationMatch! });
    expect((await stats()).deletes[key("uploadcorrupt")]).toEqual([deletes[0], deletes[0]]);
  });

  it("the provider reports no checksum for the stored object: fail closed — STORAGE_INTEGRITY / UPLOAD_CHECKSUM_UNPROVEN, only this write's own generation deleted", async () => {
    const err = await driver.put(key("uploadnocrc"), randomBytes(3000), { contentType: "application/pdf", maxBytes: 1 << 20, owner: "row" }).then(() => null, (e: unknown) => e);
    expect((err as StorageError)?.code).toBe("STORAGE_INTEGRITY");
    expect((err as StorageError)?.reason).toBe("UPLOAD_CHECKSUM_UNPROVEN");
    const deletes = (await stats()).deletes[key("uploadnocrc")] ?? [];
    expect(deletes).toHaveLength(1);
    expect(deletes[0].ifGenerationMatch).toMatch(/^[1-9]\d*$/);
  });

  it("a write that loses the no-overwrite race is a conflict and deletes nothing", async () => {
    await driver.put(key("upload-twice"), Buffer.from("first"), { contentType: "text/plain", maxBytes: 1024 });
    const err = await driver.put(key("upload-twice"), Buffer.from("second"), { contentType: "text/plain", maxBytes: 1024 }).then(() => null, (e: unknown) => e);
    expect((err as StorageError)?.code).toBe("STORAGE_CONFLICT");
    expect((await stats()).deletes[key("upload-twice")]).toBeUndefined();
  });
});
