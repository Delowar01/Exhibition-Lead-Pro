// GCS SDK download validation — HTTP-ROUTE proof (opt-in): GET /api/files/:id through a REAL API instance whose gcs
// driver talks to the loopback stand-in (helpers/gcs-emulator.mjs) with the provider's integrity headers, so the
// SDK's own end-of-download validation runs. Companion of b25-gcs-sdk-integrity.test.ts (driver level).
//
// routes/files.ts used to open the object and then await its file-name lookup (a database query) before pipeline()
// attached; a row without a stored size / digest (the shape migrate-storage --copy registers before the copy is
// verified, and keeps when the copy fails) was streamed raw. The "window" scenario makes the timing deterministic:
// the stand-in holds the object's metadata answer until the test has locked document_versions, then the whole small
// corrupted download and its failed validation land at once. With the route and driver as they were, the file-name
// lookup waited for the lock with the failed stream unowned and the API process terminated. Now the route resolves
// the file name before it opens the object, the driver owns its stream's error, and every GCS-served copy passes
// through the VerifyingStream, which releases the final chunk only after the SDK's own validation passed — so an
// unverified corrupted row can no longer reach the client as a complete 200 either.
//
// Enable with B25_GCS_INTEGRITY_HTTP_PROOF=1 and a LOCAL database in DATABASE_URL (+ SESSION_SECRET); without both it
// is skipped. Optional fixed ports: B25_GCS_INTEGRITY_API_PORT / B25_GCS_INTEGRITY_EMU_PORT. No credentials, no
// network beyond 127.0.0.1.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type * as DbModule from "@workspace/db";

// the database module and the API's auth helper are imported only when enabled: both need the environment
const enabled = process.env.B25_GCS_INTEGRITY_HTTP_PROOF === "1" && !!process.env.DATABASE_URL;
let dbm: typeof DbModule;
const here = path.dirname(fileURLToPath(import.meta.url));
const helpers = path.join(here, "helpers");
const pkg = path.join(here, "..");
const SUFFIX = Date.now();
const DOMAIN = `gcsintegrity-${SUFFIX}.invalid`;
const EMAIL = `admin@${DOMAIN}`;
const PW = "Gcs-Integrity-Proof-Password!";
const SMALL = Buffer.alloc(300, 9); // the stand-in's "small" object
const SMALL_SHA = createHash("sha256").update(SMALL).digest("hex");

let emulator: ChildProcess | null = null;
let api: ChildProcess | null = null;
let emuPort = 0;
let apiPort = 0;
let apiLog = "";
let companyId = 0;
let token = "";

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const p = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return p;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Resp = { status: number; bytes: number; sha: string; ended: boolean; error: string | null; contentLength: string | undefined };
function request(method: string, p: string): Promise<Resp> {
  return new Promise((resolve) => {
    const h = createHash("sha256");
    let bytes = 0;
    let ended = false;
    let error: string | null = null;
    let status = 0;
    let contentLength: string | undefined;
    const req = http.request({ host: "127.0.0.1", port: apiPort, method, path: p, agent: false, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      status = res.statusCode ?? 0;
      contentLength = res.headers["content-length"];
      res.on("data", (c: Buffer) => { bytes += c.length; h.update(c); });
      res.on("end", () => { ended = true; });
      res.on("close", () => resolve({ status, bytes, sha: h.digest("hex"), ended, error, contentLength }));
      res.on("error", (e) => { error = String((e as { code?: string }).code || e.message); });
    });
    req.on("error", (e) => { error = error ?? String((e as { code?: string }).code || e.message); resolve({ status, bytes, sha: "", ended, error, contentLength }); });
    req.setTimeout(15_000, () => { error = "CLIENT_TIMEOUT"; req.destroy(); });
    req.end();
  });
}
type Stats = { media: Record<string, number[]>; completed: Record<string, number>; metadata: Record<string, number> };
function stats(): Promise<Stats> {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${emuPort}/__emu/stats`, { agent: false }, (res) => { let b = ""; res.setEncoding("utf8"); res.on("data", (d) => (b += d)); res.on("end", () => resolve(JSON.parse(b))); }).on("error", reject);
  });
}
function release(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${emuPort}/__emu/release?name=${encodeURIComponent(name)}`, { agent: false }, (res) => { res.resume(); res.on("end", () => resolve()); }).on("error", reject);
  });
}
async function until(cond: (s: Stats) => boolean, boundMs = 10_000): Promise<boolean> {
  const t = Date.now();
  while (Date.now() - t < boundMs) {
    if (cond(await stats())) return true;
    await sleep(5);
  }
  return false;
}
/**
 * A pre-B25 legacy document shaped as migrate-storage --copy registers it (legacy reference, document_version
 * entity, gcs driver, legacy location; the storage key names the stand-in object, as in the Correction 9 proof, so
 * the gcs-primary read and the legacy read are the same object); `verified` = the inventory also knows its size and
 * digest (a migrated or natively written copy), otherwise both are unknown (registered, copy not verified yet).
 */
async function seedObject(behaviour: string, verified: boolean) {
  const { db, documentsTable, documentVersionsTable, storageObjectsTable } = dbm;
  const id = crypto.randomUUID();
  const reference = `/objects/uploads/${id}`;
  const name = `tenants/${companyId}/documents/${id}-${behaviour}-row`;
  const [doc] = await db.insert(documentsTable).values({ companyId, entityType: "lead", entityId: 1, name: `gcs integrity ${behaviour}`, category: "other" } as never).returning({ id: documentsTable.id });
  const [version] = await db.insert(documentVersionsTable).values({ companyId, documentId: doc.id, versionNumber: 1, objectPath: reference, fileName: "f.pdf", fileSize: SMALL.length, mimeType: "application/pdf" } as never).returning({ id: documentVersionsTable.id });
  await db.insert(storageObjectsTable).values({
    id, companyId, kind: "document", entityType: "document_version", entityId: version.id, reference, storageKey: name, driver: "gcs", legacyKey: `gs://fake-bucket/${name}`,
    contentType: "application/pdf", sizeBytes: verified ? SMALL.length : null, sha256: verified ? SMALL_SHA : null, state: "active",
  } as never);
  return { id, name };
}

beforeAll(async () => {
  if (!enabled) return;
  dbm = await import("@workspace/db");
  const { hashPassword } = await import("../src/lib/auth.js");
  const { db, companiesTable, subscriptionsTable, usersTable } = dbm;
  emuPort = Number(process.env.B25_GCS_INTEGRITY_EMU_PORT) || (await freePort());
  apiPort = Number(process.env.B25_GCS_INTEGRITY_API_PORT) || (await freePort());
  emulator = spawn(process.execPath, [path.join(helpers, "gcs-emulator.mjs")], { env: { ...process.env, EMU_PORT: String(emuPort), EMU_ROW_ID: "row" }, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<string>((resolve, reject) => {
    emulator!.stdout!.once("data", (d) => resolve(String(d).trim()));
    emulator!.once("exit", (c) => reject(new Error(`stand-in exited ${c}`)));
  });
  const [c] = await db.insert(companiesTable).values({ name: `GCS integrity ${SUFFIX}`, plan: "professional", status: "active" } as never).returning({ id: companiesTable.id });
  companyId = c.id;
  await db.insert(subscriptionsTable).values({ companyId, plan: "professional", status: "active", billingSource: "manual" } as never);
  await db.insert(usersTable).values({ email: EMAIL, passwordHash: hashPassword(PW), name: "GCS integrity proof", role: "primary_admin", companyId, isActive: true } as never);
  api = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: pkg,
    env: { ...process.env, NODE_ENV: "test", PORT: String(apiPort), OBJECT_STORAGE_DRIVER: "gcs", DEFAULT_OBJECT_STORAGE_BUCKET_ID: "fake-bucket", PRIVATE_OBJECT_DIR: "/fake-bucket/.private", OBJECT_STORAGE_AUTH: "google", STORAGE_EMULATOR_HOST: `http://127.0.0.1:${emuPort}`, LOG_LEVEL: "warn", OBJECT_STORAGE_LEGACY_FALLBACK: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  api.stdout!.on("data", (d) => (apiLog += d));
  api.stderr!.on("data", (d) => (apiLog += d));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (api.exitCode !== null) throw new Error(`API exited early (${api.exitCode})\n${apiLog.slice(-2000)}`);
    try { if ((await request("GET", "/api/healthz")).status === 200) break; } catch { /* not yet */ }
    await sleep(500);
  }
  const login = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const body = JSON.stringify({ email: EMAIL, password: PW });
    const req = http.request({ host: "127.0.0.1", port: apiPort, method: "POST", path: "/api/auth/login", agent: false, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b })); });
    req.on("error", reject);
    req.end(body);
  });
  if (login.status !== 200) throw new Error(`login failed ${login.status} ${login.body.slice(0, 200)}`);
  token = JSON.parse(login.body).token;
}, 120_000);

afterAll(async () => {
  if (!enabled) return;
  api?.kill("SIGTERM");
  emulator?.kill();
  if (api && api.exitCode === null) await Promise.race([once(api, "close"), sleep(5000)]);
  if (companyId) {
    const { db, documentVersionsTable, documentsTable, storageObjectsTable, auditLogsTable, usersTable, sessionsTable, loginAttemptsTable, subscriptionsTable, companiesTable } = dbm;
    await db.delete(documentVersionsTable).where(eq(documentVersionsTable.companyId, companyId));
    await db.delete(documentsTable).where(eq(documentsTable.companyId, companyId));
    await db.delete(storageObjectsTable).where(eq(storageObjectsTable.companyId, companyId));
    await db.delete(auditLogsTable).where(eq(auditLogsTable.companyId, companyId));
    const users = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.companyId, companyId));
    for (const u of users) await db.delete(sessionsTable).where(eq(sessionsTable.userId, u.id));
    await db.delete(loginAttemptsTable).where(eq(loginAttemptsTable.email, EMAIL));
    await db.delete(usersTable).where(eq(usersTable.companyId, companyId));
    await db.delete(subscriptionsTable).where(eq(subscriptionsTable.companyId, companyId));
    await db.delete(companiesTable).where(eq(companiesTable.id, companyId));
  }
});

const run = enabled ? describe : describe.skip;
run(`GCS SDK download validation — HTTP route proof: GET /api/files/:id through a real API wired to the stand-in (node ${process.versions.node})`, () => {
  const alive = async () => {
    expect(api!.exitCode, `API process exited\n${apiLog.slice(-3000)}`).toBeNull();
    expect((await request("GET", "/api/healthz")).status).toBe(200);
    expect(apiLog).not.toMatch(/Unhandled 'error' event|Emitted 'error' event|triggerUncaughtException/);
  };

  it("window: the corrupted download of an unverified row fails the moment the object is opened (file-name lookup held) — the API process survives, the client gets no file, and the API serves the next request", async () => {
    const { db } = dbm;
    const { id, name } = await seedObject("holdmeta-small-sdkcorrupt", false);
    const pending = request("GET", `/api/files/${id}`);
    expect(await until((s) => (s.metadata[name] ?? 0) >= 1)).toBe(true); // the route is inside openObject (metadata held)
    let result: Resp | null = null;
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE document_versions IN ACCESS EXCLUSIVE MODE`); // the file-name lookup now waits
      await release(name);
      expect(await until((s) => (s.completed[name] ?? 0) >= 1)).toBe(true); // the whole corrupted body was served
      await sleep(500); // the SDK's validation has failed meanwhile (before the fix: the API process died here)
      expect(api!.exitCode, `API process exited while the route waited\n${apiLog.slice(-3000)}`).toBeNull();
    });
    result = await pending;
    expect(result.ended && result.status === 200 && result.bytes === SMALL.length).toBe(false); // never a complete 200
    expect(result.bytes).toBe(0);
    await alive();
  }, 60_000);

  it("a verified row (inventory size + digest) whose provider copy is corrupted: the VerifyingStream withholds the final chunk — a truncated transfer, never a complete file; the API survives", async () => {
    const { id } = await seedObject("small-sdkcorrupt", true);
    const r = await request("GET", `/api/files/${id}`);
    expect(r.ended && r.status === 200 && r.bytes === SMALL.length).toBe(false);
    expect(r.sha).not.toBe(SMALL_SHA);
    await alive();
  }, 30_000);

  it("an unverified row whose provider copy is corrupted, the route already streaming when the provider answers: the SDK reports the mismatch only after the last byte, and the final chunk is withheld until then — a truncated transfer, never a complete 200; the API survives", async () => {
    const { id } = await seedObject("late-small-sdkcorrupt", false);
    const r = await request("GET", `/api/files/${id}`);
    expect(r.ended && r.status === 200 && r.bytes === SMALL.length).toBe(false);
    expect(r.bytes).toBeLessThan(SMALL.length);
    expect(r.sha).not.toBe(SMALL_SHA);
    await alive();
  }, 30_000);

  it("a healthy validated download (verified and unverified rows) delivers the exact bytes", async () => {
    for (const verified of [true, false]) {
      const { id } = await seedObject("small-hashed", verified);
      const r = await request("GET", `/api/files/${id}`);
      expect(r.status).toBe(200);
      expect(r.bytes).toBe(SMALL.length);
      expect(r.sha).toBe(SMALL_SHA);
      expect(r.ended).toBe(true);
    }
    await alive();
  }, 30_000);
});
