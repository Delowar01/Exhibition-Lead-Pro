// GCS read streams with the SDK's OWN end-of-download validation (crc32c / md5 against the provider's x-goog-hash)
// — the real GcsStorageDriver and the real SDK against the loopback stand-in (helpers/gcs-emulator.mjs, behaviours
// "hashed" / "sdkcorrupt"), each scenario in a CHILD PROCESS without any uncaught-exception handler
// (helpers/gcs-integrity-child.ts), so an error nobody owns is a dead child, never a hidden rejection.
//
// The defect: a validation failure (CONTENT_DOWNLOAD_MISMATCH — last byte corrupted, same size) that reaches the
// driver's stream before its consumer has attached was re-emitted by the internal listener of rs.pipe(out) with no
// other listener: migrate-storage --copy (FsStorageDriver.put awaits its directory / temp-file system calls before
// its pipeline) died without a summary, and any API consumer that awaits I/O first (routes/files.ts) could take the
// API process down the same way. The Correction 9 stand-in scenarios never exercised it: without the integrity
// headers the SDK skips its validation. No credentials, no network beyond 127.0.0.1, no database.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const helpers = path.join(here, "helpers");
const WATCHDOG_MS = 25_000;
const SMALL_SHA = "17d6fad36a7bc722ce24aa1f3ee8d2d9aeecb9d3e2eec760a807aed56c16b4cf"; // 300 bytes of 0x09
const LARGE_SHA = "653186269c00c0561bfcc636c14a56a857f4b9e0e27a560e5745a83c99d7ecd6"; // 1 MiB of 0x05

let emulator: ReturnType<typeof spawn> | null = null;
let port = 0;

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const p = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return p;
}

type ChildResult = { code: number | null; out: string; hung: boolean };
async function child(scenario: string): Promise<ChildResult> {
  const proc = spawn(process.execPath, ["--import", "tsx", path.join(helpers, "gcs-integrity-child.ts"), scenario], {
    cwd: path.join(here, ".."),
    // config.ts (imported through the migration core) requires a session secret; the child never uses it
    env: { ...process.env, STORAGE_EMULATOR_HOST: `http://127.0.0.1:${port}`, SESSION_SECRET: process.env.SESSION_SECRET || "gcs-integrity-child-only" },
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
  expect(r.out, r.out).not.toMatch(/Unhandled 'error' event|Emitted 'error' event|triggerUncaughtException/);
  expect(r.out).not.toContain("RUN_ERROR");
  expect(r.out).not.toContain("UNEXPECTED");
  expect(r.out, r.out).toContain("SCENARIO_DONE");
  expect(r.out).toMatch(/^DRAINED after=\d+ms active=\["PipeWrap","PipeWrap"\]$/m);
  expect(r.out).not.toContain("NOT_DRAINED");
  expect(r.out).toMatch(/^EXIT 0$/m);
  expect(r.code).toBe(0);
}

beforeAll(async () => {
  port = await freePort();
  emulator = spawn(process.execPath, [path.join(helpers, "gcs-emulator.mjs")], { cwd: path.join(here, ".."), env: { ...process.env, EMU_PORT: String(port), EMU_ROW_ID: "row" }, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<string>((resolve, reject) => {
    emulator!.stdout!.once("data", (d) => resolve(String(d).trim()));
    emulator!.once("exit", (c) => reject(new Error(`stand-in exited ${c}`)));
  });
}, 20_000);

afterAll(() => {
  emulator?.kill();
});

describe(`GCS SDK download validation — real driver, real SDK, loopback stand-in, child process (node ${process.versions.node})`, () => {
  it("migrate-storage --copy: a corrupted legacy object is recorded as failed (STORAGE_INTEGRITY) in the summary; nothing is published, no temporary file is left, the healthy object is copied", async () => {
    const r = await child("migrate-copy");
    expect(r.out).toContain("SUMMARY complete=false processed=3 copied=1 failed=2 checksum_mismatch=0");
    expect(r.out).toContain('PROBLEMS [{"status":"failed","code":"STORAGE_INTEGRITY"},{"status":"failed","code":"STORAGE_INTEGRITY"}]');
    expect(r.out).toContain("ROW[small-hashed] driver=fs sha_known=true object_published=true");
    expect(r.out).toContain(`ROW[small-hashed] read-back END bytes=300 sha=${SMALL_SHA} finished=true expected=${SMALL_SHA} row_sha_matches=true`);
    expect(r.out).toContain("ROW[small-sdkcorrupt] driver=gcs sha_known=false object_published=false");
    expect(r.out).toContain("ROW[large-sdkcorrupt] driver=gcs sha_known=false object_published=false");
    expect(r.out).toContain("FILES total=1 tmp=0");
    expect(r.out).toContain("ALIVE after migrate-storage --copy");
    expectClean(r);
  }, 40_000);

  it("FsStorageDriver.put fed from a corrupted download (small: fails before the put's pipeline exists; 1 MiB: fails mid-copy) rejects with STORAGE_INTEGRITY, publishes nothing and removes its temporary file", async () => {
    const r = await child("fs-put-corrupt");
    expect(r.out).toContain("PUT[small-sdkcorrupt] rejected code=STORAGE_INTEGRITY reason=PROVIDER_CHECKSUM_MISMATCH exists=false");
    expect(r.out).toContain("PUT[large-sdkcorrupt] rejected code=STORAGE_INTEGRITY reason=PROVIDER_CHECKSUM_MISMATCH exists=false");
    expect(r.out).toContain("FILES total=0 tmp=0");
    expectClean(r);
  }, 40_000);

  it("a consumer that attaches after an await (the routes/files.ts pattern) receives STORAGE_INTEGRITY for a download that already failed; the process survives", async () => {
    const r = await child("late-consumer-corrupt");
    expect(r.out).toContain("after the await: destroyed=true errored=STORAGE_INTEGRITY");
    expect(r.out).toContain("ERROR code=STORAGE_INTEGRITY reason=PROVIDER_CHECKSUM_MISMATCH bytes=0 finished=false");
    expect(r.out).toContain("source[small-sdkcorrupt]: media_attempts=[200] completed=1");
    expectClean(r);
  }, 40_000);

  it("a healthy validated download consumed after the same await delivers the exact bytes", async () => {
    const r = await child("late-consumer-healthy");
    expect(r.out).toContain(`END bytes=300 sha=${SMALL_SHA} finished=true expected=${SMALL_SHA}`);
    expectClean(r);
  }, 40_000);

  it("consumers attached at once: healthy validated downloads are exact; a corrupted download ends in STORAGE_INTEGRITY after its bytes and never as a clean end (also through the migration's digestStream)", async () => {
    const r = await child("active-consumer");
    expect(r.out).toContain(`ACTIVE[small-hashed] END bytes=300 sha=${SMALL_SHA} finished=true`);
    expect(r.out).toContain(`ACTIVE[large-hashed] END bytes=1048576 sha=${LARGE_SHA} finished=true`);
    expect(r.out).toContain("ACTIVE[small-sdkcorrupt] ERROR code=STORAGE_INTEGRITY reason=PROVIDER_CHECKSUM_MISMATCH bytes=300 finished=false");
    expect(r.out).toContain("ACTIVE[large-sdkcorrupt] ERROR code=STORAGE_INTEGRITY reason=PROVIDER_CHECKSUM_MISMATCH bytes=1048576 finished=false");
    expect(r.out).toContain("DIGEST[large-sdkcorrupt] rejected code=STORAGE_INTEGRITY reason=PROVIDER_CHECKSUM_MISMATCH");
    expectClean(r);
  }, 40_000);

  it("a consumer that closes before the provider answered (HEAD, Correction 9) on a corrupted object: no crash", async () => {
    const r = await child("cancel-corrupt");
    expect(r.out).toContain("source[small-sdkcorrupt]: media_attempts=[200]");
    expect(r.out).toContain("ALIVE after cancel of a corrupted download");
    expectClean(r);
  }, 40_000);

  it("filesystem driver, same late-consumer pattern: a tampered object (STORAGE_CORRUPT) and an object under another key (STORAGE_WRONG_KEY) reach the consumer as errors; the process survives; a healthy object is exact", async () => {
    const r = await child("fs-late-consumer");
    expect(r.out).toMatch(/^FS\[tampered\] ERROR code=STORAGE_CORRUPT reason=- bytes=0 finished=false$/m);
    expect(r.out).toMatch(/^FS\[wrong-key\] ERROR code=STORAGE_WRONG_KEY reason=- bytes=0 finished=false$/m);
    expect(r.out).toMatch(/^FS\[healthy\] END bytes=4800 sha=([0-9a-f]{64}) finished=true expected=\1$/m);
    expect(r.out).toContain("ALIVE after fs late consumers");
    expectClean(r);
  }, 40_000);

  it("PRE-EXISTING SDK behaviour (characterization): one failed download resets the SDK's process-wide connection pool and a concurrent download that is mid-body then neither ends nor errors — its consumer has to bound it", async () => {
    const r = await child("collateral-stall");
    expect(r.out).toContain("victim in flight: true");
    expect(r.out).toContain("failing download: ERROR code=STORAGE_INTEGRITY reason=PROVIDER_CHECKSUM_MISMATCH");
    expect(r.out).toContain("victim: STALL received_all=false after=3000ms");
    expect(r.out).toContain("ALIVE after collateral stall");
    expectClean(r);
  }, 40_000);

  it("migrate-storage --copy with two rows in flight: the corrupted object fails (STORAGE_INTEGRITY / PROVIDER_CHECKSUM_MISMATCH); the healthy copy it stalled is bounded, detached and copied again alone — the run reaches its summary with no temporary file", async () => {
    const r = await child("migrate-concurrent");
    expect(r.out).toContain("SUMMARY complete=false processed=2 copied=1 failed=1 retried=1 within_bound=true");
    expect(r.out).toContain("ROW[large-slowbody-hashed] driver=fs outcome=copied sha_matches=true");
    expect(r.out).toContain("ROW[late-small-sdkcorrupt] driver=gcs outcome=failed:STORAGE_INTEGRITY:PROVIDER_CHECKSUM_MISMATCH");
    expect(r.out).toContain("FILES published=1 tmp=0");
    expectClean(r);
  }, 60_000);

  it("migrate-storage --copy cascade (three rows, two in flight): detaching the stalled copy instead of tearing it down does not stall the next one — one retry, every healthy object copied", async () => {
    const r = await child("migrate-cascade");
    expect(r.out).toContain("SUMMARY complete=false processed=3 copied=2 failed=1 retried=1 within_bound=true");
    expect(r.out).toContain("ROW[large-slowbody-hashed] driver=fs outcome=copied sha_matches=true");
    expect(r.out).toContain("ROW[late-small-sdkcorrupt] driver=gcs outcome=failed:STORAGE_INTEGRITY:PROVIDER_CHECKSUM_MISMATCH");
    expect(r.out).toContain("ROW[large-slowbody-hashed-second] driver=fs outcome=copied sha_matches=true");
    expect(r.out).toContain("FILES published=2 tmp=0");
    expectClean(r);
  }, 60_000);

  it("the migrate-storage exit guard: a run whose event loop drains while it is still pending exits 1 with a sanitized line, never 0 (the \"complete\" code)", async () => {
    const r = await child("unsettled-exit");
    expect(r.hung).toBe(false);
    expect(r.out).toContain("MIGRATION_UNSETTLED");
    expect(r.out).not.toContain("SCENARIO_DONE");
    expect(r.out).toMatch(/^EXIT 1$/m);
    expect(r.code).toBe(1);
  }, 40_000);
});
