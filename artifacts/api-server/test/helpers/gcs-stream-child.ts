// Child process for test/b25c9-gcs-stream-cancel.test.ts: exercises the REAL GcsStorageDriver against the
// loopback stand-in (helpers/gcs-emulator.mjs) in its own process, WITHOUT any uncaught-exception handler,
// so an uncaught stream error surfaces as a process failure. The child never calls process.exit on the
// success path: after the scenario it reports SCENARIO_DONE and lets the event loop drain naturally
// (DRAINED + the remaining active resources at 'beforeExit', then EXIT <code>); a loop that has not
// drained 5 s later reports NOT_DRAINED with the resources still alive and exits 97. The parent adds a
// SIGKILL watchdog on top. argv[2] = scenario, argv[3] = sha256 of the stand-in's object bytes.
import { Storage } from "@google-cloud/storage";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Writable, type Readable } from "node:stream";
import type { StorageObjectRow } from "@workspace/db";
import type { StorageError } from "../../src/storage/contract.js";
import { FsStorageDriver } from "../../src/storage/fs-driver.js";
import { GcsStorageDriver } from "../../src/storage/gcs-driver.js";
import { tenantKey, type StorageKind } from "../../src/storage/keys.js";
import type { InventoryAdapter } from "../../src/storage/migration.js";
import { VerifyingStream } from "../../src/storage/verify.js";

const scenario = process.argv[2] || "cancel-before-response";
const expectedSha = process.argv[3] || "";
const EMU = process.env.STORAGE_EMULATOR_HOST || "";
const TAG = randomBytes(3).toString("hex"); // per-process object names: the stand-in's statistics stay isolated
const t0 = Date.now();
const ms = () => Date.now() - t0;
const say = (s: string) => console.log(s);
const sleep = (n: number) => new Promise((r) => setTimeout(r, n));
const K = (behaviour: string) => `tenants/1/documents/${TAG}-${behaviour}-row`;
const MAX = 25 << 20;
// short retry budget: a provider that keeps failing must surface within seconds, not after the SDK's default back-off
const driver = new GcsStorageDriver(new Storage({ apiEndpoint: EMU, projectId: "x", retryOptions: { maxRetries: 1, retryDelayMultiplier: 1, totalTimeout: 3, maxRetryDelay: 1 } }), "fake-bucket");
const open = (behaviour: string, maxBytes = MAX) => driver.getStream(K(behaviour), { maxBytes });

type Stats = { media: Record<string, number[]>; aborted: Record<string, number>; completed: Record<string, number>; metadata: Record<string, number>; open: number };
function stats(): Promise<Stats> {
  // plain http.get without keep-alive so the statistics request never holds the event loop open
  return new Promise((resolve, reject) => {
    http.get(`${EMU}/__emu/stats`, { agent: false }, (res) => { let b = ""; res.setEncoding("utf8"); res.on("data", (d) => (b += d)); res.on("end", () => resolve(JSON.parse(b))); res.on("error", reject); }).on("error", reject);
  });
}
function sink() {
  const h = createHash("sha256");
  let n = 0;
  const w = new Writable({ write(c, _e, cb) { h.update(c); n += c.length; cb(); } });
  return { w, done: () => ({ n, sha: h.digest("hex") }) };
}
async function readAll(s: Readable) {
  const k = sink();
  await pipeline(s, k.w);
  return k.done();
}
/** What the consumer observes within a bound: END, ERROR (code/reason) or STALL (no end, no error). */
function outcome(s: Readable, boundMs: number): Promise<string> {
  return new Promise((resolve) => {
    let bytes = 0;
    const t = setTimeout(() => resolve(`STALL bytes=${bytes} after=${boundMs}ms destroyed=${s.destroyed}`), boundMs);
    s.on("data", (c: Buffer) => (bytes += c.length));
    s.once("error", (e: any) => { clearTimeout(t); resolve(`ERROR code=${e.code || e.name} reason=${e.reason || "-"} bytes=${bytes} at=${ms()}ms`); });
    s.once("end", () => { clearTimeout(t); resolve(`END bytes=${bytes}`); });
  });
}
/** Poll the stand-in until it has answered `n` media attempts for the object (or give up after `boundMs`). */
async function untilAttempts(behaviour: string, n: number, boundMs = 5000): Promise<number> {
  const t = Date.now();
  for (;;) {
    const st = await stats();
    const a = st.media[K(behaviour)] || [];
    if (a.length >= n) return a.length;
    if (Date.now() - t > boundMs) return a.length;
    await sleep(5);
  }
}
/** B25 C10 — a private filesystem object store for one scenario (outside the repository; removed before the drain check). */
function fsTarget() {
  const root = mkdtempSync(path.join(os.tmpdir(), "b25c10-"));
  const fs = new FsStorageDriver({ root, key: randomBytes(32) });
  /** Every file under the root (relative paths), temporary files included. */
  const files = (): string[] => (readdirSync(root, { recursive: true, withFileTypes: true }) as Array<{ isFile(): boolean; parentPath: string; name: string }>).filter((e) => e.isFile()).map((e) => path.relative(root, path.join(e.parentPath, e.name))).sort();
  const tmpFiles = () => files().filter((f) => path.basename(f).startsWith(".tmp-"));
  return { root, fs, files, tmpFiles, remove: () => rmSync(root, { recursive: true, force: true }) };
}
const SMALL = Buffer.alloc(16 * 1024, 7); // the stand-in's "small" object
const smallSha = createHash("sha256").update(SMALL).digest("hex");
const errLine = (e: unknown) => { const x = e as StorageError & { name?: string }; return `code=${x.code || x.name} reason=${x.reason || "-"} cause=${x.causeInfo?.code ?? "-"}`; };

const source = async (behaviour: string) => { const st = await stats(); const n = K(behaviour); return `source[${behaviour}]: media_attempts=${JSON.stringify(st.media[n] || [])} aborted=${st.aborted[n] || 0} completed=${st.completed[n] || 0} open_connections=${st.open}`; };

async function run() {
  if (scenario === "cancel-before-response") {
    // what routes/files.ts does for HEAD: the consumer closes before the provider has answered (400 ms delay, chunked body)
    const s = await open("late-slowbody");
    s.stream.destroy();
    await sleep(1500);
    say(await source("late-slowbody")); // the delayed response arrived AFTER the cancel and was torn down (aborted=1)
    const d = await readAll((await open("plain")).stream);
    say(`ALIVE after cancel-before-response; later GET ok bytes=${d.n} sha_match=${d.sha === expectedSha}`);
  } else if (scenario === "cancel-before-response-fast") {
    // the same close, against a provider that answers immediately (the response races the cancel)
    const s = await open("slowbody");
    s.stream.destroy();
    await sleep(800);
    say(await source("slowbody")); // torn down as soon as the response was handed over (aborted=1)
    const d = await readAll((await open("plain2")).stream);
    say(`ALIVE after cancel-before-response-fast; later GET ok bytes=${d.n} sha_match=${d.sha === expectedSha}`);
  } else if (scenario === "cancel-long-delay") {
    // cancel, then the provider answers only 2.5 s later: the request stays open until that answer (pre-existing
    // SDK behaviour — the SDK exposes no abort for a read stream), then it is torn down without a crash
    const s = await open("verylate-slowbody");
    s.stream.destroy();
    await sleep(600);
    say(`before the delayed response: ${await source("verylate-slowbody")}`);
    await sleep(2600);
    say(`after the delayed response: ${await source("verylate-slowbody")}`);
    say("ALIVE after cancel-long-delay");
  } else if (scenario === "get") {
    const d = await readAll((await open("plain")).stream);
    say(`GET ok bytes=${d.n} sha_match=${d.sha === expectedSha}`);
  } else if (scenario === "disconnect") {
    // the client goes away mid-body (slowbody: 8 KiB every 20 ms)
    const s = await open("slowbody");
    await new Promise<void>((resolve) => s.stream.once("data", () => { s.stream.destroy(); resolve(); }));
    await sleep(800);
    say(await source("slowbody")); // the provider saw its response aborted (aborted=1)
    say("ALIVE after mid-body disconnect");
  } else if (scenario === "midfail") {
    // the provider drops the socket after 4 KiB: the consumer observes neither end nor error (SDK stall)
    const s = await open("midfail");
    say(await outcome(s.stream, 3000));
    say(`active resources while stalled: ${JSON.stringify(process.getActiveResourcesInfo())}`);
    say(await source("midfail"));
    s.stream.destroy(); // the consumer (route / proxy / client) must bound the stall
    await sleep(300);
    say(`active resources after destroy: ${JSON.stringify(process.getActiveResourcesInfo())}`);
    say("ALIVE after provider mid-body failure");
  } else if (scenario === "badsha") {
    const s = await open("badsha");
    const v = new VerifyingStream({ sizeBytes: 200 * 1024, sha256: expectedSha });
    const k = sink();
    try { await pipeline(s.stream, v, k.w); say("UNEXPECTED: integrity mismatch not detected"); } catch (e: any) { say(`integrity mismatch surfaced code=${e.code || e.name} reason=${e.reason || "-"}`); }
    await sleep(300);
    say("ALIVE after integrity mismatch");
  } else if (scenario === "error-before-response") {
    // the provider answers 500 on every media attempt: the driver re-opens twice (READ_ATTEMPTS = 3) and the error surfaces
    const s = await open("err500");
    say(await outcome(s.stream, 8000));
    say(await source("err500")); // media_attempts=[500,500]
    say("ALIVE after provider error before the response");
  } else if (scenario === "cancel-then-error") {
    // the consumer closes BEFORE the provider errors (delayed 500): nothing is left to crash on
    const s = await open("late-err500");
    s.stream.destroy();
    await sleep(3000);
    say(await source("late-err500"));
    say("ALIVE after cancel-then-error");
  } else if (scenario === "retry-ordering") {
    // first media attempt 500, second 200: the driver's bounded re-open (the SDK's own stream retry is off:
    // it is the second crash path) delivers the exact bytes from the second attempt
    const d = await readAll((await open("flaky")).stream);
    say(await source("flaky")); // media_attempts=[500,200]
    say(`GET after retry ok bytes=${d.n} sha_match=${d.sha === expectedSha}`);
  } else if (scenario === "media-404") {
    const s = await open("media404");
    say(await outcome(s.stream, 5000)); // ERROR code=STORAGE_NOT_FOUND
    say("ALIVE after media 404");
  } else if (scenario === "head-404") {
    try { await open("meta404"); say("UNEXPECTED: absent object opened"); } catch (e: any) { say(`thrown before any stream code=${e.code || e.name}`); }
    say("ALIVE after head 404");
  } else if (scenario === "maxbytes-head") {
    try { await open("plain", 100 * 1024); say("UNEXPECTED: oversized object opened"); } catch (e: any) { say(`thrown before any stream code=${e.code || e.name}`); }
    say(await source("plain")); // media_attempts=[] — refused on metadata alone
    say("ALIVE after maxBytes refusal on metadata");
  } else if (scenario === "maxbytes-data") {
    // metadata claims 1024 bytes (passes the head check for maxBytes 4096) but 200 KiB arrive
    const s = await open("lies-slowbody", 4096);
    say(await outcome(s.stream, 5000)); // ERROR code=STORAGE_TOO_LARGE
    await sleep(800);
    say(await source("lies-slowbody")); // the source transfer was torn down (aborted=1)
    say("ALIVE after maxBytes enforcement on the data path");
  } else if (scenario === "repeat-concurrent") {
    // five immediate cancels issued concurrently while three full reads are outstanding, then five more
    // cancels and five full reads in sequence
    const cancels = Promise.all(Array.from({ length: 5 }, async () => { const s = await open("late-slowbody"); s.stream.destroy(); }));
    const reads = Promise.all(Array.from({ length: 3 }, async () => readAll((await open("plain")).stream)));
    await cancels;
    const r = await reads;
    for (let i = 0; i < 5; i++) { const s = await open("late-slowbody"); s.stream.destroy(); }
    for (let i = 0; i < 5; i++) r.push(await readAll((await open("plain")).stream));
    await sleep(1500);
    say(await source("late-slowbody")); // aborted=10
    say(`ALIVE after 10 cancels + 8 full reads sha_all_match=${r.every((d) => d.sha === expectedSha && d.n === 200 * 1024)}`);
  } else if (scenario === "cancel-during-first-backoff") {
    // attempt 1 answers 500 -> the driver schedules its re-open; the consumer leaves DURING that delay:
    // no further attempt may be opened (red: a second request still goes out)
    const s = await open("err500");
    await untilAttempts("err500", 1);
    s.stream.destroy();
    await sleep(1200);
    say(await source("err500")); // media_attempts=[500]
    say("ALIVE after cancel during the first backoff");
  } else if (scenario === "cancel-during-later-backoff") {
    // attempts 1 and 2 answer 500; the consumer leaves during the second delay (400 ms): attempts stay two
    const s = await open("err500");
    await untilAttempts("err500", 2);
    s.stream.destroy();
    await sleep(1500);
    say(await source("err500")); // media_attempts=[500,500]
    say("ALIVE after cancel during a later backoff");
  } else if (scenario === "exhausted-attempts") {
    // an active consumer: three attempts, then the terminal failure surfaces
    const s = await open("err500");
    say(await outcome(s.stream, 8000)); // ERROR code=STORAGE_UNAVAILABLE
    say(await source("err500")); // media_attempts=[500,500,500]
    say("ALIVE after exhausted attempts");
  } else if (scenario === "sdk-hash-ok") {
    // B25 C10 — the SDK's end-of-download check is active (x-goog-hash) and passes: the filesystem put receives
    // the exact bytes; `out` ends only after the SDK stream closed cleanly
    const t = fsTarget();
    const put = await t.fs.put("tenants/1/documents/ok", (await open("small-sdkhash")).stream, { contentType: "application/pdf", maxBytes: MAX });
    const back = await readAll((await t.fs.getStream("tenants/1/documents/ok", { maxBytes: MAX })).stream);
    say(`PUT ok bytes=${put.sizeBytes} sha_match=${put.sha256 === smallSha} readback_match=${back.sha === smallSha} tmp_files=${JSON.stringify(t.tmpFiles())}`);
    t.remove();
  } else if (scenario === "sdk-mismatch-fs-put") {
    // B25 C10 — the reported crash: a small legacy object whose body disagrees with x-goog-hash, piped into the
    // filesystem put. put subscribes only after its own mkdir / open; whether the SDK fails first is a race in a
    // real run (see sdk-mismatch-migration), so here the SDK is given the time to fail BEFORE put is called.
    // Red before the fix: uncaught 'error' event. After: put rejects and leaves no temporary file.
    const t = fsTarget();
    const s = await open("small-sdkmismatch");
    await sleep(500);
    try {
      await t.fs.put("tenants/1/documents/bad", s.stream, { contentType: "application/pdf", maxBytes: MAX });
      say("UNEXPECTED: a mismatching download was stored");
    } catch (e) {
      say(`PUT rejected ${errLine(e)}`);
    }
    say(`target files=${JSON.stringify(t.files())} tmp_files=${JSON.stringify(t.tmpFiles())}`);
    t.remove();
    say("ALIVE after SDK download mismatch into the filesystem put");
  } else if (scenario === "sdk-mismatch-late-consumer") {
    // B25 C10 — the SDK has downloaded, checked and failed the object BEFORE anyone subscribed to the stream
    // (what routes/files.ts does while it looks up the file name): the failure waits on the stream for the consumer
    const s = await open("small-sdkmismatch");
    await sleep(500);
    say(`before subscribing: destroyed=${s.stream.destroyed} errored=${(s.stream.errored as StorageError | null)?.code ?? "-"}`);
    try {
      await readAll(s.stream);
      say("UNEXPECTED: a mismatching download completed");
    } catch (e) {
      say(`late consumer rejected ${errLine(e)}`);
    }
    say("ALIVE after a failure that preceded the consumer");
  } else if (scenario === "sdk-mismatch-migration") {
    // B25 C10 — migrate-storage --copy core (runMigration) with the REAL legacy driver as source and the REAL
    // filesystem driver as target, four rows in flight at once, one of them a download mismatch. Red before the
    // fix: the process exits 1 with no summary, the other rows stay on gcs and a .tmp-* file can be left behind.
    const t = fsTarget();
    const rows = new Map<string, StorageObjectRow>();
    for (const behaviour of ["small-sdkhash", "small-sdkmismatch", "small-plain", "plain"]) {
      const id = randomUUID();
      rows.set(id, { id, companyId: 1, kind: "document", reference: `/objects/uploads/${id}`, storageKey: tenantKey("document", 1, id), driver: "gcs", legacyKey: `gs://fake-bucket/${K(behaviour)}`, contentType: "application/pdf", sizeBytes: null, sha256: null, state: "active", entityType: null, entityId: null, mirrorState: null, mirrorKey: null, leaseToken: null, leaseExpiresAt: null, lastError: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null } as StorageObjectRow);
    }
    const inventory: InventoryAdapter = {
      findByReference: async () => null,
      register: async () => null,
      listPending: async (afterId, limit) => [...rows.values()].filter((r) => r.state === "active" && r.legacyKey).sort((a, b) => (a.id < b.id ? -1 : 1)).filter((r) => !afterId || r.id > afterId).slice(0, limit),
      update: async (id, patch) => void Object.assign(rows.get(id)!, patch),
    };
    const limits = { document: MAX, export: MAX, report: MAX, scan_image: MAX, branding_logo: MAX } as Record<StorageKind, number>;
    // loaded here: the migration core reads the API config (SESSION_SECRET), which no other scenario needs
    const { runMigration } = await import("../../src/storage/migration.js");
    const summary = await runMigration({ mode: "copy", source: driver, target: t.fs, inventory, discover: async () => ({ candidates: [], unattributable: 0 }), limits, concurrency: 4 });
    const byBehaviour = [...rows.values()].map((r) => `${/-(small-sdkhash|small-sdkmismatch|small-plain|plain)-row$/.exec(r.legacyKey!)![1]}:${r.driver}`).sort();
    say(`SUMMARY processed=${summary.processed} copied=${summary.counts.copied} failed=${summary.counts.failed} complete=${summary.complete} problems=${JSON.stringify(summary.problems.map((p) => ({ status: p.status, code: p.code })))}`);
    say(`rows ${JSON.stringify(byBehaviour)}`);
    say(`target objects=${t.files().length} tmp_files=${JSON.stringify(t.tmpFiles())}`);
    t.remove();
    say("ALIVE after a copy run with a download mismatch");
  } else if (scenario === "sdk-hash-ok-immediate-consumer" || scenario === "sdk-mismatch-immediate-consumer") {
    // B25 C11 — a consumer attached at once (no I/O of its own first), like routes/files.ts once its file-name
    // lookup is done. The SDK passes every byte through before its end-of-download x-goog-hash check decides; the
    // driver releases the final chunk only after the SDK stream closed cleanly, so a mismatching body can never
    // reach the consumer complete — only truncated, ending in the SDK's error — while a matching one is exact.
    const s = await open(scenario === "sdk-hash-ok-immediate-consumer" ? "small-sdkhash" : "small-sdkmismatch");
    const k = sink();
    let ended = false;
    s.stream.once("end", () => (ended = true));
    let verdict: string;
    try {
      await pipeline(s.stream, k.w);
      verdict = "completed";
    } catch (e) {
      verdict = `rejected ${errLine(e)}`;
    }
    const d = k.done();
    say(`immediate consumer ${verdict} bytes=${d.n} complete=${d.n === SMALL.length} sha_match=${d.sha === smallSha} ended=${ended}`);
    say("ALIVE after an immediate consumer");
  } else if (scenario === "fs-corrupt-late-consumer") {
    // B25 C10 — the filesystem driver's read stream has the same window: a small object that fails
    // authentication (here: one ciphertext byte flipped on the volume) is rejected before a consumer that
    // awaits other I/O first has subscribed. Red before the fix: uncaught 'error' event.
    const t = fsTarget();
    await t.fs.put("tenants/1/documents/c", SMALL, { contentType: "application/pdf", maxBytes: MAX });
    const file = path.join(t.root, "tenants/1/documents/c");
    const b = readFileSync(file);
    b[b.length - 5] ^= 1;
    writeFileSync(file, b);
    const s = await t.fs.getStream("tenants/1/documents/c", { maxBytes: MAX });
    await sleep(200);
    try {
      await readAll(s.stream);
      say("UNEXPECTED: a tampered object was served");
    } catch (e) {
      say(`late consumer rejected ${errLine(e)}`);
    }
    t.remove();
    say("ALIVE after a tampered filesystem object");
  } else {
    say(`UNKNOWN scenario ${scenario}`);
    process.exitCode = 95;
  }
}

run()
  .then(() => {
    const tDone = ms();
    say(`SCENARIO_DONE at=${tDone}ms`);
    process.once("beforeExit", () => say(`DRAINED after=${ms() - tDone}ms active=${JSON.stringify(process.getActiveResourcesInfo())}`));
    // fires ONLY if something still keeps the loop alive 5 s after the scenario (unref: it never delays a natural exit)
    setTimeout(() => { say(`NOT_DRAINED after=5000ms active=${JSON.stringify(process.getActiveResourcesInfo())}`); process.exit(97); }, 5000).unref();
  })
  .catch((e) => { say(`RUN_ERROR ${e && e.code ? e.code : e}`); process.exitCode = 96; });
process.on("exit", (code) => say(`EXIT ${code}`));
