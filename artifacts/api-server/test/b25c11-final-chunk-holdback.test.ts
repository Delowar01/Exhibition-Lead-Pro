// B25 Correction 11 — the GCS read stream holds back its most recent chunk and releases it only once the SDK
// stream has closed cleanly after 'end'.
//
// The finding: for a pre-B25 legacy object whose inventory row has no sha256 / size_bytes, storage.service's
// verifiedStream returns the driver stream unchanged (provider-level integrity only). The provider-level check is
// the SDK's end-of-download x-goog-hash validation (CONTENT_DOWNLOAD_MISMATCH), which decides only after the last
// byte has passed through it. A driver that forwarded every chunk at once had by then handed GET /api/files/:id
// the whole body; with Content-Length set, a client parsed a complete 200 with WRONG bytes before the server
// destroyed the socket (8 of 10 concurrent GETs in the C10 route proof). Held back, a mismatch can only produce a
// truncated transfer, never a complete wrong file — the rule VerifyingStream already applies to rows with a digest.
//
//   • in-process: a fake SDK stream drives every ordering deterministically (clean close, error after the last
//     byte, single-chunk failure, premature close, limit breach, backpressure / bounded memory)
//   • child process: the REAL GcsStorageDriver (real SDK) against the loopback stand-in (helpers/gcs-emulator.mjs,
//     "small-sdkhash" / "small-sdkmismatch") with a consumer attached at once
// No credentials, no Google endpoint, no network beyond 127.0.0.1, no database.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import path from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StorageError } from "../src/storage/contract.js";
import { GcsStorageDriver } from "../src/storage/gcs-driver.js";

// ── in-process: a fake SDK read stream ────────────────────────────────────────
type FakeClient = ConstructorParameters<typeof GcsStorageDriver>[0];
async function open(opts: { maxBytes?: number; make?: () => PassThrough } = {}) {
  const streams: PassThrough[] = [];
  const client = {
    bucket: () => ({
      file: () => ({
        getMetadata: async () => [{ size: "6", contentType: "application/pdf", generation: "1760000000000001", metadata: {} }],
        createReadStream: () => {
          const rs = (opts.make ?? (() => new PassThrough()))();
          streams.push(rs);
          return rs;
        },
      }),
    }),
  } as unknown as FakeClient;
  const { stream } = await new GcsStorageDriver(client, "fake-bucket").getStream("tenants/1/documents/row", { maxBytes: opts.maxBytes ?? 1 << 20 });
  return { out: stream, streams };
}
function observe(out: Readable) {
  const o = { chunks: [] as Buffer[], error: null as StorageError | null, ended: false, get text() { return Buffer.concat(this.chunks).toString(); }, get bytes() { return this.chunks.reduce((n, c) => n + c.length, 0); } };
  out.on("data", (c: Buffer) => o.chunks.push(c));
  out.once("error", (e) => (o.error = e as StorageError));
  out.once("end", () => (o.ended = true));
  return o;
}
const macrotask = () => new Promise<void>((r) => setTimeout(r, 0));
async function settle(n = 3) {
  for (let i = 0; i < n; i++) await macrotask();
}
const mismatch = () => Object.assign(new Error("download mismatch"), { code: "CONTENT_DOWNLOAD_MISMATCH" });

describe("B25 C11 — the final chunk is withheld until a clean close (fake SDK stream, in-process)", () => {
  it("a clean read: every chunk but the last is released at once, the last only after the SDK stream closed; exact bytes, in order", async () => {
    const { out, streams } = await open({ make: () => new PassThrough({ autoDestroy: false }) });
    const o = observe(out);
    const rs = streams[0];
    rs.emit("response", {});
    rs.write(Buffer.from("aa"));
    await settle();
    expect(o.bytes).toBe(0); // the only chunk so far is the held one
    rs.write(Buffer.from("bb"));
    rs.end(Buffer.from("cc"));
    await once(rs, "end");
    await settle();
    expect(o.text).toBe("aabb"); // 'end' alone releases nothing
    expect(o.ended).toBe(false);
    rs.destroy(); // the SDK stream closes after its clean end
    await settle();
    expect(o.text).toBe("aabbcc");
    expect(o.ended).toBe(true);
    expect(o.error).toBeNull();
  });

  it("the SDK's mismatch ordering — every byte passes through, then an error and no 'end': the final chunk is never released", async () => {
    const { out, streams } = await open();
    const o = observe(out);
    const rs = streams[0];
    rs.emit("response", {});
    rs.write(Buffer.from("aa"));
    rs.write(Buffer.from("bb"));
    rs.write(Buffer.from("cX")); // the last chunk: the one whose bytes the SDK's hash check then rejects
    await settle();
    expect(o.text).toBe("aabb");
    rs.destroy(mismatch());
    await settle();
    expect(o.error?.code).toBe("STORAGE_UNAVAILABLE");
    expect(o.error?.causeInfo?.code).toBe("CONTENT_DOWNLOAD_MISMATCH");
    expect(o.text).toBe("aabb"); // truncated: the complete (wrong) body never reaches the consumer
    expect(o.ended).toBe(false);
  });

  it("a single-chunk object that fails the SDK's check: the consumer receives no byte at all", async () => {
    const { out, streams } = await open();
    const o = observe(out);
    streams[0].emit("response", {});
    streams[0].write(Buffer.from("whole-body"));
    await settle();
    expect(o.bytes).toBe(0);
    streams[0].destroy(mismatch());
    await settle();
    expect(o.error?.causeInfo?.code).toBe("CONTENT_DOWNLOAD_MISMATCH");
    expect(o.bytes).toBe(0);
    expect(o.ended).toBe(false);
  });

  it("an SDK stream that closes without 'end' drops the held chunk (PREMATURE_CLOSE)", async () => {
    const { out, streams } = await open();
    const o = observe(out);
    streams[0].emit("response", {});
    streams[0].write(Buffer.from("aa"));
    streams[0].write(Buffer.from("bb"));
    await settle();
    streams[0].destroy();
    await settle();
    expect(o.error?.reason).toBe("PREMATURE_CLOSE");
    expect(o.text).toBe("aa");
    expect(o.ended).toBe(false);
  });

  it("a maxBytes breach drops the held chunk: STORAGE_TOO_LARGE and nothing beyond what was already released", async () => {
    const { out, streams } = await open({ maxBytes: 1024 });
    const o = observe(out);
    streams[0].emit("response", {});
    streams[0].write(Buffer.alloc(600, 1));
    streams[0].write(Buffer.alloc(600, 2)); // 1200 > 1024
    await settle();
    expect(o.error?.code).toBe("STORAGE_TOO_LARGE");
    expect(o.bytes).toBe(0);
    expect(streams[0].destroyed).toBe(true);
  });

  it("bounded memory: a consumer that does not read pauses the SDK stream through backpressure; reading later delivers every byte exactly", async () => {
    const { out, streams } = await open({ make: () => new PassThrough({ autoDestroy: true }) });
    const rs = streams[0];
    rs.emit("response", {});
    const CHUNK = 8 * 1024;
    const N = 64; // 512 KiB, far beyond out's own buffers
    for (let i = 0; i < N; i++) rs.write(Buffer.alloc(CHUNK, i));
    await settle();
    expect(rs.isPaused()).toBe(true); // backpressure reached the SDK stream
    // the driver keeps at most one chunk of its own on top of out's buffers; the rest waits at the source
    expect(out.readableLength + out.writableLength).toBeLessThanOrEqual(out.readableHighWaterMark + out.writableHighWaterMark + CHUNK);
    expect(rs.readableLength + rs.writableLength).toBeGreaterThan(N * CHUNK / 2);
    const o = observe(out);
    rs.end();
    await once(out, "end");
    expect(o.bytes).toBe(N * CHUNK);
    expect(o.chunks.every((c, i) => c.length === CHUNK && c[0] === i)).toBe(true);
    expect(o.error).toBeNull();
  });
});

// ── child process: the real SDK against the loopback stand-in ─────────────────
const here = path.dirname(fileURLToPath(import.meta.url));
const helpers = path.join(here, "helpers");
const WATCHDOG_MS = 20_000;
let emulator: ReturnType<typeof spawn> | null = null;
let port = 0;
let sha = "";

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const p = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return p;
}
type ChildResult = { code: number | null; out: string; hung: boolean };
async function child(scenario: string): Promise<ChildResult> {
  const proc = spawn(process.execPath, ["--import", "tsx", path.join(helpers, "gcs-stream-child.ts"), scenario, sha], {
    cwd: path.join(here, ".."),
    env: { ...process.env, STORAGE_EMULATOR_HOST: `http://127.0.0.1:${port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let hung = false;
  proc.stdout!.on("data", (d) => (out += d));
  proc.stderr!.on("data", (d) => (out += d));
  const watchdog = setTimeout(() => { hung = true; proc.kill("SIGKILL"); }, WATCHDOG_MS);
  const [code] = (await once(proc, "close")) as [number | null];
  clearTimeout(watchdog);
  return { code, out, hung };
}
function expectClean(r: ChildResult) {
  expect(r.hung, `child hung (killed by the watchdog)\n${r.out}`).toBe(false);
  expect(r.out, r.out).not.toMatch(/Unhandled 'error' event|uncaughtException|triggerUncaughtException/);
  expect(r.out).not.toContain("RUN_ERROR");
  expect(r.out).toContain("SCENARIO_DONE");
  expect(r.out).toMatch(/^DRAINED after=\d+ms active=\["PipeWrap","PipeWrap"\]$/m);
  expect(r.out).toMatch(/^EXIT 0$/m);
  expect(r.code).toBe(0);
}

describe(`B25 C11 — real SDK, consumer attached at once (child process, loopback stand-in; node ${process.versions.node})`, () => {
  beforeAll(async () => {
    port = await freePort();
    emulator = spawn(process.execPath, [path.join(helpers, "gcs-emulator.mjs")], { env: { ...process.env, EMU_PORT: String(port), EMU_ROW_ID: "row" }, stdio: ["ignore", "pipe", "pipe"] });
    sha = await new Promise<string>((resolve, reject) => {
      emulator!.stdout!.once("data", (d) => resolve(String(d).trim()));
      emulator!.once("exit", (c) => reject(new Error(`stand-in exited ${c}`)));
    });
  }, 20_000);
  afterAll(() => {
    emulator?.kill();
  });

  it("a body that passes the SDK's x-goog-hash check is delivered complete and exact", async () => {
    const r = await child("sdk-hash-ok-immediate-consumer");
    expect(r.out).toContain("immediate consumer completed bytes=16384 complete=true sha_match=true ended=true");
    expectClean(r);
  }, 30_000);

  it("a body that fails the SDK's check never reaches the consumer complete: truncated, never ended, rejected with CONTENT_DOWNLOAD_MISMATCH", async () => {
    const r = await child("sdk-mismatch-immediate-consumer");
    const m = /^immediate consumer rejected code=STORAGE_UNAVAILABLE reason=- cause=CONTENT_DOWNLOAD_MISMATCH bytes=(\d+) complete=false sha_match=false ended=false$/m.exec(r.out);
    expect(m, r.out).not.toBeNull();
    expect(Number(m![1])).toBeLessThan(16 * 1024);
    expectClean(r);
  }, 30_000);
});
