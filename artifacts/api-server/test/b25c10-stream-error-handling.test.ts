// B25 Correction 10 — a storage read stream must never turn a provider / envelope failure into an uncaught
// exception, whenever that failure arrives and whenever the consumer subscribes.
//
// The reported defect: migrate-storage --copy pipes the legacy GCS read stream into FsStorageDriver.put. For a
// small object the SDK downloads the whole body, runs its end-of-download x-goog-hash check and raises
// CONTENT_DOWNLOAD_MISMATCH before put — still awaiting mkdir / open — has subscribed. The driver's output
// PassThrough then emitted 'error' with no listener and the process exited 1: no summary, the remaining rows
// unprocessed, possibly a .tmp-* file left on the volume. The filesystem driver's read stream had the same
// window (a small object failing authentication), reachable from routes/files.ts, which awaits the file-name
// lookup between openObject() and pipeline().
//
//   • child-process proofs: the REAL GcsStorageDriver (real SDK) against the loopback stand-in
//     (helpers/gcs-emulator.mjs: "sdkhash" / "sdkmismatch" / "small") and the REAL FsStorageDriver, in a child
//     WITHOUT any uncaught-exception handler — a crash is a non-zero exit (red before the fix on node 22 and 24)
//   • in-process: a fake SDK stream drives every late / out-of-band ordering deterministically, including an
//     error after 'end' and an error after 'close'
// No credentials, no Google endpoint, no network beyond 127.0.0.1, no database.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import path from "node:path";
import { PassThrough, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StorageError } from "../src/storage/contract.js";
import { GcsStorageDriver } from "../src/storage/gcs-driver.js";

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
    // the migration core loads the API config, which requires SESSION_SECRET; this child authenticates nothing
    env: { ...process.env, STORAGE_EMULATOR_HOST: `http://127.0.0.1:${port}`, SESSION_SECRET: process.env.SESSION_SECRET || "b25c10-child-only" },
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
/** No crash, SCENARIO_DONE, a natural drain (only the stdio pipes left) and exit code 0. */
function expectClean(r: ChildResult) {
  expect(r.hung, `child hung (killed by the watchdog)\n${r.out}`).toBe(false);
  expect(r.out, r.out).not.toMatch(/Unhandled 'error' event|uncaughtException|triggerUncaughtException/);
  expect(r.out).not.toContain("RUN_ERROR");
  expect(r.out).not.toContain("UNEXPECTED");
  expect(r.out).toContain("SCENARIO_DONE");
  expect(r.out).toMatch(/^DRAINED after=\d+ms active=\["PipeWrap","PipeWrap"\]$/m);
  expect(r.out).toMatch(/^EXIT 0$/m);
  expect(r.code).toBe(0);
}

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

describe(`B25 C10 — SDK download mismatch and unobserved stream errors (child process, real SDK + real drivers; node ${process.versions.node})`, () => {
  it("the SDK's end-of-download check is active and passes: the filesystem put stores the exact bytes", async () => {
    const r = await child("sdk-hash-ok");
    expect(r.out).toContain("PUT ok bytes=16384 sha_match=true readback_match=true tmp_files=[]");
    expectClean(r);
  }, 30_000);

  it("a download mismatch that the SDK raises before the filesystem put has subscribed: put rejects, no temporary file, the process stays alive", async () => {
    const r = await child("sdk-mismatch-fs-put");
    expect(r.out).toContain("PUT rejected code=STORAGE_UNAVAILABLE reason=- cause=CONTENT_DOWNLOAD_MISMATCH");
    expect(r.out).toContain("target files=[] tmp_files=[]");
    expect(r.out).toContain("ALIVE after SDK download mismatch into the filesystem put");
    expectClean(r);
  }, 30_000);

  it("a failure that precedes the consumer waits on the stream and reaches the late consumer", async () => {
    const r = await child("sdk-mismatch-late-consumer");
    expect(r.out).toContain("before subscribing: destroyed=true errored=STORAGE_UNAVAILABLE");
    expect(r.out).toContain("late consumer rejected code=STORAGE_UNAVAILABLE reason=- cause=CONTENT_DOWNLOAD_MISMATCH");
    expectClean(r);
  }, 30_000);

  it("migrate-storage --copy core: the mismatching row is reported failed and stays on gcs, every other row is copied, the summary is produced and no temporary file is left", async () => {
    const r = await child("sdk-mismatch-migration");
    expect(r.out).toContain('SUMMARY processed=4 copied=3 failed=1 complete=false problems=[{"status":"failed","code":"STORAGE_UNAVAILABLE"}]');
    expect(r.out).toContain('rows ["plain:fs","small-plain:fs","small-sdkhash:fs","small-sdkmismatch:gcs"]');
    expect(r.out).toContain("target objects=3 tmp_files=[]");
    expect(r.out).toContain("ALIVE after a copy run with a download mismatch");
    expectClean(r);
  }, 30_000);

  it("filesystem read stream: a small object that fails authentication before the consumer subscribed is reported to the consumer, not thrown", async () => {
    const r = await child("fs-corrupt-late-consumer");
    expect(r.out).toContain("late consumer rejected code=STORAGE_CORRUPT reason=- cause=ENVELOPE_AUTH_FAILED");
    expect(r.out).toContain("ALIVE after a tampered filesystem object");
    expectClean(r);
  }, 30_000);
});

// ── in-process: a fake SDK read stream for every ordering ─────────────────────
type FakeClient = ConstructorParameters<typeof GcsStorageDriver>[0];
async function open(make: () => PassThrough = () => new PassThrough()) {
  const streams: PassThrough[] = [];
  const client = {
    bucket: () => ({
      file: () => ({
        getMetadata: async () => [{ size: "4", contentType: "application/pdf", generation: "1760000000000001", metadata: {} }],
        createReadStream: () => {
          const rs = make();
          streams.push(rs);
          return rs;
        },
      }),
    }),
  } as unknown as FakeClient;
  const { stream } = await new GcsStorageDriver(client, "fake-bucket").getStream("tenants/1/documents/row", { maxBytes: 1024 });
  return { out: stream, streams };
}
function observe(out: Readable) {
  const o = { bytes: 0, error: null as StorageError | null, ended: false };
  out.on("data", (c: Buffer) => (o.bytes += c.length));
  out.once("error", (e) => (o.error = e as StorageError));
  out.once("end", () => (o.ended = true));
  return o;
}
const macrotask = () => new Promise<void>((r) => setTimeout(r, 0));
async function settle(n = 3) {
  for (let i = 0; i < n; i++) await macrotask();
}
const mismatch = () => Object.assign(new Error("download mismatch"), { code: "CONTENT_DOWNLOAD_MISMATCH" });
const transient = (code: number) => Object.assign(new Error(`provider ${code}`), { code });
const drain = () => new Writable({ write(_c, _e, cb) { cb(); } });

describe("B25 C10 — late and out-of-band SDK stream events (fake SDK stream, in-process)", () => {
  it("an error raised before any consumer subscribed waits on the stream: a late pipeline() rejects with it", async () => {
    const { out, streams } = await open();
    streams[0].emit("response", {});
    streams[0].write(Buffer.from("ab"));
    streams[0].destroy(mismatch());
    await settle();
    expect(out.destroyed).toBe(true);
    expect((out.errored as StorageError | null)?.code).toBe("STORAGE_UNAVAILABLE");
    await expect(pipeline(out, drain())).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE", causeInfo: { code: "CONTENT_DOWNLOAD_MISMATCH" } });
  });

  it("an SDK error after 'end' but before 'close' fails the read: the consumer never sees a clean end", async () => {
    // autoDestroy off: the fake SDK stream stays open after 'end' until it is destroyed
    const { out, streams } = await open(() => new PassThrough({ autoDestroy: false }));
    const o = observe(out);
    const rs = streams[0];
    const ended = once(rs, "end");
    rs.emit("response", {});
    rs.write(Buffer.from("ab"));
    rs.end(Buffer.from("cd"));
    await ended;
    await settle();
    expect(o.bytes).toBe(2); // B25 Correction 11: the final chunk is held back until a clean close
    expect(o.ended).toBe(false); // 'end' alone never completes the read
    rs.destroy(mismatch());
    await settle();
    expect(o.error?.code).toBe("STORAGE_UNAVAILABLE");
    expect(o.error?.causeInfo?.code).toBe("CONTENT_DOWNLOAD_MISMATCH");
    expect(o.ended).toBe(false);
    expect(o.bytes).toBe(2); // ...and dropped with the failure
  });

  it("an error emitted on the SDK stream between its 'end' and its auto-close also fails the read", async () => {
    const { out, streams } = await open();
    const o = observe(out);
    const rs = streams[0];
    rs.once("end", () => rs.emit("error", mismatch())); // synchronous, before the stream's own auto-destroy
    rs.emit("response", {});
    rs.end(Buffer.from("abcd"));
    await settle();
    expect(o.error?.code).toBe("STORAGE_UNAVAILABLE");
    expect(o.ended).toBe(false);
  });

  it("a clean read ends the output (and releases its final chunk) only once the SDK stream has closed", async () => {
    const { out, streams } = await open(() => new PassThrough({ autoDestroy: false }));
    const o = observe(out);
    const rs = streams[0];
    rs.emit("response", {});
    rs.write(Buffer.from("ab"));
    rs.end(Buffer.from("cd"));
    await settle();
    expect(o.bytes).toBe(2); // B25 Correction 11: "cd" is held back until the clean close
    expect(o.ended).toBe(false);
    rs.destroy();
    await settle();
    expect(o.bytes).toBe(4);
    expect(o.ended).toBe(true);
    expect(o.error).toBeNull();
  });

  it("an error emitted after the SDK stream closed is absorbed: no throw, and the completed read stays complete", async () => {
    const { out, streams } = await open();
    const o = observe(out);
    const rs = streams[0];
    rs.emit("response", {});
    rs.end(Buffer.from("abcd"));
    await settle();
    expect(o.ended).toBe(true);
    expect(rs.closed).toBe(true);
    // emit('error') throws synchronously when nothing listens: the driver's listener lives as long as the stream
    expect(() => rs.emit("error", mismatch())).not.toThrow();
    await settle();
    expect(o.error).toBeNull();
    expect(o.bytes).toBe(4);
  });

  it("an SDK stream that closes without ending (and without an error) is a failure, never a short object", async () => {
    const { out, streams } = await open();
    const o = observe(out);
    streams[0].emit("response", {});
    streams[0].write(Buffer.from("ab"));
    await settle();
    streams[0].destroy();
    await settle();
    expect(o.error?.code).toBe("STORAGE_UNAVAILABLE");
    expect(o.error?.reason).toBe("PREMATURE_CLOSE");
    expect(o.ended).toBe(false);
  });

  it("a late error from an attempt that a re-open replaced is absorbed: no further re-open, the live attempt delivers the exact bytes", async () => {
    const { out, streams } = await open();
    const o = observe(out);
    streams[0].emit("error", transient(503));
    await new Promise((r) => setTimeout(r, 300)); // the driver's first back-off is 200 ms
    expect(streams).toHaveLength(2);
    expect(() => streams[0].emit("error", transient(503))).not.toThrow(); // the replaced attempt speaks again
    await new Promise((r) => setTimeout(r, 600));
    expect(streams).toHaveLength(2); // never a second, parallel re-open into the same output
    streams[1].emit("response", {});
    streams[1].end(Buffer.from("abcd"));
    await settle();
    expect(o.bytes).toBe(4);
    expect(o.ended).toBe(true);
    expect(o.error).toBeNull();
  });
});
