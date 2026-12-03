// Child process for test/b25-gcs-sdk-integrity.test.ts: the REAL GcsStorageDriver (real SDK) against the loopback
// stand-in (helpers/gcs-emulator.mjs) with the provider's integrity headers, so the SDK runs its own
// end-of-download validation (CONTENT_DOWNLOAD_MISMATCH). Like gcs-stream-child.ts it installs NO
// uncaught-exception handler: an 'error' event nobody owns terminates the process, which the parent observes as
// a missing SCENARIO_DONE / a non-zero exit. On success it never calls process.exit; it reports SCENARIO_DONE and
// lets the loop drain (DRAINED, then EXIT <code>). argv[2] = scenario. No credentials, no network beyond 127.0.0.1.
import { Storage } from "@google-cloud/storage";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Writable, type Readable } from "node:stream";
import type { InsertStorageObject, StorageObjectRow } from "@workspace/db";
import { FsStorageDriver } from "../../src/storage/fs-driver.js";
import { GcsStorageDriver } from "../../src/storage/gcs-driver.js";
import { tenantKey, type StorageKind } from "../../src/storage/keys.js";
import { digestStream, runMigration, type InventoryAdapter, type MigrationCandidate } from "../../src/storage/migration.js";

const scenario = process.argv[2] || "late-consumer-corrupt";
const EMU = process.env.STORAGE_EMULATOR_HOST || "";
const TAG = randomBytes(3).toString("hex"); // per-process object names: the stand-in's statistics stay isolated
const t0 = Date.now();
const ms = () => Date.now() - t0;
const say = (s: string) => console.log(s);
const sleep = (n: number) => new Promise((r) => setTimeout(r, n));
const MAX = 25 << 20;
const LIMITS: Record<StorageKind, number> = { document: MAX, export: MAX, report: MAX, scan_image: MAX, branding_logo: MAX };
const SMALL = Buffer.alloc(300, 9); // the stand-in's "small" object
const LARGE = Buffer.alloc(1024 * 1024, 5); // the stand-in's "large" object
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const driver = new GcsStorageDriver(new Storage({ apiEndpoint: EMU, projectId: "x", retryOptions: { maxRetries: 1, retryDelayMultiplier: 1, totalTimeout: 3, maxRetryDelay: 1 } }), "fake-bucket");
const name = (behaviour: string) => `tenants/1/exports/${TAG}-${behaviour}-row`;

type Stats = { media: Record<string, number[]>; aborted: Record<string, number>; completed: Record<string, number> };
function stats(): Promise<Stats> {
  return new Promise((resolve, reject) => {
    http.get(`${EMU}/__emu/stats`, { agent: false }, (res) => { let b = ""; res.setEncoding("utf8"); res.on("data", (d) => (b += d)); res.on("end", () => resolve(JSON.parse(b))); res.on("error", reject); }).on("error", reject);
  });
}
const source = async (behaviour: string) => { const st = await stats(); const n = name(behaviour); return `source[${behaviour}]: media_attempts=${JSON.stringify(st.media[n] || [])} completed=${st.completed[n] || 0} aborted=${st.aborted[n] || 0}`; };

/** A consumer that records what it saw: bytes, whether its write side finished (a clean end reached it), the error. */
async function consume(s: Readable): Promise<string> {
  const h = createHash("sha256");
  let n = 0;
  let finished = false;
  const w = new Writable({ write(c, _e, cb) { h.update(c); n += c.length; cb(); }, final(cb) { finished = true; cb(); } });
  try {
    await pipeline(s, w);
    return `END bytes=${n} sha=${h.digest("hex")} finished=${finished}`;
  } catch (e: any) {
    return `ERROR code=${e.code || e.name} reason=${e.reason || "-"} bytes=${n} finished=${finished}`;
  }
}

/** Every file below the fs root, relative ("<dir>/<file>"); temporary files show up as ".tmp-…". */
async function files(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(path.relative(root, p));
    }
  };
  await walk(root);
  return out.sort();
}

function memoryInventory() {
  const rows = new Map<string, StorageObjectRow>();
  const adapter: InventoryAdapter = {
    async findByReference(companyId, kind, reference) {
      return [...rows.values()].find((r) => r.companyId === companyId && r.kind === kind && r.reference === reference) ?? null;
    },
    // the shape migration-db.ts registers: driver gcs, size and digest unknown until the copy is verified
    async register(c, { id, storageKey }) {
      const now = new Date();
      const row = { id, companyId: c.companyId, kind: c.kind, entityType: c.entityType, entityId: c.entityId, reference: c.reference, storageKey, driver: "gcs", legacyKey: c.legacyKey, contentType: c.contentType ?? "application/octet-stream", sizeBytes: null, sha256: null, state: "active", mirrorState: null, mirrorKey: null, leaseToken: null, leaseExpiresAt: null, lastError: null, createdAt: now, updatedAt: now, deletedAt: null } as unknown as StorageObjectRow;
      rows.set(id, row);
      return row;
    },
    async listPending(afterId, limit) {
      return [...rows.values()].filter((r) => r.state === "active" && r.legacyKey && r.driver === "gcs").sort((a, b) => (a.id < b.id ? -1 : 1)).filter((r) => !afterId || r.id > afterId).slice(0, limit);
    },
    async update(id, patch: Partial<InsertStorageObject>) {
      Object.assign(rows.get(id)!, patch);
    },
  };
  return { rows, adapter };
}

async function run() {
  if (scenario === "migrate-copy") {
    // migrate-storage --copy (one row at a time) over three registered legacy objects: one healthy, one small
    // corrupted object (its download AND its failed validation complete while FsStorageDriver.put is still awaiting
    // its directory and temp-file system calls) and one 1 MiB corrupted object (validation fails mid-copy)
    const root = await mkdtemp(path.join(os.tmpdir(), "lcp-gcs-integrity-"));
    try {
      const target = new FsStorageDriver({ root, key: randomBytes(32) });
      await target.init();
      const { rows, adapter } = memoryInventory();
      const behaviours = ["small-hashed", "small-sdkcorrupt", "large-sdkcorrupt"];
      const candidates: MigrationCandidate[] = behaviours.map((b, i) => ({ companyId: 1, kind: "export", entityType: "export_run", entityId: i + 1, reference: `/objects/exports/${TAG}-${b}`, legacyKey: `gs://fake-bucket/${name(b)}`, contentType: "text/csv" }));
      const summary = await runMigration({ mode: "copy", source: driver, target, inventory: adapter, discover: async () => ({ candidates, unattributable: 0 }), limits: LIMITS, concurrency: 1, newId: randomUUID });
      say(`SUMMARY complete=${summary.complete} processed=${summary.processed} copied=${summary.counts.copied} failed=${summary.counts.failed} checksum_mismatch=${summary.counts.checksum_mismatch}`);
      say(`PROBLEMS ${JSON.stringify(summary.problems.map((p) => ({ status: p.status, code: p.code })).sort((a, b) => (a.code ?? "").localeCompare(b.code ?? "")))}`);
      for (const [i, b] of behaviours.entries()) {
        const row = [...rows.values()].find((r) => r.entityId === i + 1)!;
        const stored = (await files(root)).includes(row.storageKey);
        say(`ROW[${b}] driver=${row.driver} sha_known=${row.sha256 !== null} object_published=${stored}`);
        if (row.driver === "fs") say(`ROW[${b}] read-back ${await consume((await target.getStream(row.storageKey, { maxBytes: MAX })).stream)} expected=${sha(SMALL)} row_sha_matches=${row.sha256 === sha(SMALL)}`);
      }
      const all = await files(root);
      say(`FILES total=${all.length} tmp=${all.filter((f) => path.basename(f).startsWith(".tmp-")).length}`);
      say(await source("small-sdkcorrupt"));
      say(await source("large-sdkcorrupt"));
      say("ALIVE after migrate-storage --copy");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } else if (scenario === "fs-put-corrupt") {
    // FsStorageDriver.put fed straight from the driver's stream (what the migration copy does), both sizes
    const root = await mkdtemp(path.join(os.tmpdir(), "lcp-gcs-integrity-"));
    try {
      const target = new FsStorageDriver({ root, key: randomBytes(32) });
      for (const b of ["small-sdkcorrupt", "large-sdkcorrupt"]) {
        const key = tenantKey("export", 1, randomUUID());
        const { stream } = await driver.getStream(name(b), { maxBytes: MAX });
        try {
          await target.put(key, stream, { contentType: "text/csv", maxBytes: MAX });
          say(`UNEXPECTED: corrupted object published [${b}]`);
        } catch (e: any) {
          say(`PUT[${b}] rejected code=${e.code} reason=${e.reason || "-"} exists=${await target.exists(key)}`);
        }
      }
      const all = await files(root);
      say(`FILES total=${all.length} tmp=${all.filter((f) => path.basename(f).startsWith(".tmp-")).length}`);
      say("ALIVE after fs put of corrupted downloads");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } else if (scenario === "late-consumer-corrupt") {
    // the consumption pattern of routes/files.ts (GET): the object is opened, then the route awaits I/O (its
    // file-name lookup) before pipeline() attaches; the whole small download and its failed validation land
    // inside that await
    const { stream } = await driver.getStream(name("small-sdkcorrupt"), { maxBytes: MAX });
    await sleep(400);
    say(`after the await: destroyed=${stream.destroyed} errored=${stream.errored ? (stream.errored as any).code : "-"}`);
    say(await consume(stream));
    say(await source("small-sdkcorrupt"));
    say("ALIVE after a late consumer of a corrupted download");
  } else if (scenario === "late-consumer-healthy") {
    const { stream } = await driver.getStream(name("small-hashed"), { maxBytes: MAX });
    await sleep(400);
    say(`${await consume(stream)} expected=${sha(SMALL)}`);
    say("ALIVE after a late consumer of a healthy download");
  } else if (scenario === "active-consumer") {
    // a consumer attached at once (digestStream, the migration's read-back helper): healthy and corrupted, both sizes
    for (const b of ["small-hashed", "large-hashed", "small-sdkcorrupt", "large-sdkcorrupt"]) {
      const { stream } = await driver.getStream(name(b), { maxBytes: MAX });
      say(`ACTIVE[${b}] ${await consume(stream)} expected=${sha(b.startsWith("small") ? SMALL : LARGE)}`);
    }
    for (const b of ["large-sdkcorrupt"]) {
      try {
        await digestStream((await driver.getStream(name(b), { maxBytes: MAX })).stream);
        say(`UNEXPECTED: digestStream accepted a corrupted download [${b}]`);
      } catch (e: any) {
        say(`DIGEST[${b}] rejected code=${e.code} reason=${e.reason || "-"}`);
      }
    }
    say("ALIVE after active consumers");
  } else if (scenario === "collateral-stall") {
    // PRE-EXISTING SDK behaviour (characterization, unchanged by any fix here): when one download fails (or is
    // cancelled) the SDK destroys its process-wide keep-alive connection pool; a concurrent download that is
    // mid-body on it then neither ends nor errors. Victim: 1 MiB, 8 KiB every 20 ms; the corrupted download fails
    // while the victim is in flight.
    const { stream: victim } = await driver.getStream(name("large-slowbody-hashed"), { maxBytes: MAX });
    let vb = 0;
    const outcome = new Promise<string>((resolve) => {
      const t = setTimeout(() => resolve(`STALL received_all=${vb === LARGE.length} after=3000ms`), 3000);
      const w = new Writable({ write(c, _e, cb) { vb += c.length; cb(); } });
      pipeline(victim, w).then(() => { clearTimeout(t); resolve(`END bytes=${vb}`); }, (e: any) => { clearTimeout(t); resolve(`ERROR code=${e.code} bytes=${vb}`); });
    });
    await sleep(150);
    say(`victim in flight: ${vb > 0 && vb < LARGE.length}`);
    say(`failing download: ${await consume((await driver.getStream(name("small-sdkcorrupt"), { maxBytes: MAX })).stream)}`);
    say(`victim: ${await outcome}`);
    victim.destroy(); // the consumer must bound the stall (routes/files.ts: the client / proxy; the migration: its idle bound)
    await sleep(200);
    say("ALIVE after collateral stall");
  } else if (scenario === "migrate-concurrent" || scenario === "migrate-cascade") {
    // migrate-storage --copy with copies in flight together. "migrate-concurrent": a healthy 1 MiB object served
    // slowly, and a corrupted object whose (delayed) failure resets the SDK's connection pool while the healthy copy
    // is mid-body. "migrate-cascade" adds a second healthy slow object that starts after that failure: tearing the
    // stalled copy down would reset the pool again and stall it too (wave after wave). Expected: the stalled copy is
    // bounded and detached (not torn down), copied again alone at the end, and the second healthy object never
    // stalls — every healthy object is copied, only the corrupted one fails.
    const root = await mkdtemp(path.join(os.tmpdir(), "lcp-gcs-integrity-"));
    try {
      const target = new FsStorageDriver({ root, key: randomBytes(32) });
      await target.init();
      const { rows, adapter } = memoryInventory();
      const behaviours = scenario === "migrate-cascade" ? ["large-slowbody-hashed", "late-small-sdkcorrupt", "large-slowbody-hashed-second"] : ["large-slowbody-hashed", "late-small-sdkcorrupt"];
      const candidates: MigrationCandidate[] = behaviours.map((b, i) => ({ companyId: 1, kind: "export", entityType: "export_run", entityId: i + 1, reference: `/objects/exports/${TAG}-${b}`, legacyKey: `gs://fake-bucket/${name(b)}`, contentType: "text/csv" }));
      let n = 0;
      const tStart = Date.now();
      const summary = await runMigration({ mode: "copy", source: driver, target, inventory: adapter, discover: async () => ({ candidates, unattributable: 0 }), limits: LIMITS, concurrency: 2, sourceIdleMs: 2000, newId: () => `00000000-0000-4000-8000-00000000000${++n}` });
      say(`SUMMARY complete=${summary.complete} processed=${summary.processed} copied=${summary.counts.copied} failed=${summary.counts.failed} retried=${summary.retried} within_bound=${Date.now() - tStart < 20_000}`);
      for (const [i, b] of behaviours.entries()) {
        const row = [...rows.values()].find((r) => r.entityId === i + 1)!;
        const item = summary.problems.find((p) => p.objectId === row.id);
        say(`ROW[${b}] driver=${row.driver} outcome=${item ? `${item.status}:${item.code}:${item.reason ?? "-"}` : "copied"}${row.driver === "fs" ? ` sha_matches=${row.sha256 === sha(LARGE)}` : ""}`);
      }
      const all = await files(root);
      say(`FILES published=${all.filter((f) => !path.basename(f).startsWith(".tmp-")).length} tmp=${all.filter((f) => path.basename(f).startsWith(".tmp-")).length}`);
      say("ALIVE after concurrent migrate-storage --copy");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } else if (scenario === "unsettled-exit") {
    // the command's guard: a run whose event loop drains while it is still pending exits 1, never 0 ("complete")
    const { guardUnsettledExit } = await import("../../src/storage/migration-cli.js");
    guardUnsettledExit();
    await new Promise(() => undefined); // never settles; nothing keeps the loop alive
  } else if (scenario === "fs-late-consumer") {
    // the FILESYSTEM driver under the same late-consumer pattern (no stand-in involved): a tampered object and an
    // object written under another key fail on their first read, while nobody is attached
    const root = await mkdtemp(path.join(os.tmpdir(), "lcp-gcs-integrity-"));
    try {
      const fsd = new FsStorageDriver({ root, key: randomBytes(32), chunkSize: 1024 });
      const keyed = new FsStorageDriver({ root, key: randomBytes(32), chunkSize: 1024 });
      const plain = Buffer.from("id,name\n".repeat(600));
      const tampered = tenantKey("document", 1, randomUUID());
      const foreign = tenantKey("document", 1, randomUUID());
      const healthy = tenantKey("document", 1, randomUUID());
      await fsd.put(tampered, plain, { contentType: "text/csv", maxBytes: MAX });
      await keyed.put(foreign, plain, { contentType: "text/csv", maxBytes: MAX });
      await fsd.put(healthy, plain, { contentType: "text/csv", maxBytes: MAX });
      const file = path.join(root, ...tampered.split("/"));
      const bytes = await readFile(file);
      bytes[7 + bytes.readUInt16BE(5) + 4] ^= 0xff;
      await writeFile(file, bytes);
      for (const [label, key] of [["tampered", tampered], ["wrong-key", foreign], ["healthy", healthy]] as const) {
        const { stream } = await fsd.getStream(key, { maxBytes: MAX });
        await sleep(400);
        say(`FS[${label}] ${await consume(stream)}${label === "healthy" ? ` expected=${sha(plain)}` : ""}`);
      }
      say("ALIVE after fs late consumers");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } else if (scenario === "cancel-corrupt") {
    // HEAD: the consumer closes before the provider answered (Correction 9 path) on a corrupted object
    const { stream } = await driver.getStream(name("small-sdkcorrupt"), { maxBytes: MAX });
    stream.destroy();
    await sleep(500);
    say(await source("small-sdkcorrupt"));
    say("ALIVE after cancel of a corrupted download");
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
    setTimeout(() => { say(`NOT_DRAINED after=5000ms active=${JSON.stringify(process.getActiveResourcesInfo())}`); process.exit(97); }, 5000).unref();
  })
  .catch((e) => { say(`RUN_ERROR ${e && e.code ? e.code : e}`); process.exitCode = 96; });
process.on("exit", (code) => say(`EXIT ${code}`));
