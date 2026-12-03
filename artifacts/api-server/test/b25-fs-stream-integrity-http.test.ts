// Filesystem driver read errors — HTTP-ROUTE proof (opt-in): GET /api/files/:id through a REAL API instance on the
// fs driver (the hosted primary), with objects written by this test into the API's own encrypted root.
//
// routes/files.ts used to open the object and only then await its file-name lookup (a database query) before
// pipeline() attached. The fs driver fails a tampered object or an object under another encryption key on its very
// first read, so the failure landed in that gap on the driver's stream with nobody listening, and the API process
// terminated. Deterministic window: the row's entity is an export run, so the file-name lookup reads export_runs
// while the live-association check (kind "document") reads documents / document_versions; the test holds an
// ACCESS EXCLUSIVE lock on export_runs for the duration of the request. Fixed twice over: the route now resolves the
// file name before opening the object, and the driver owns its stream's error until a consumer attaches.
//
// Enable with B25_FS_INTEGRITY_HTTP_PROOF=1 and a LOCAL database in DATABASE_URL (+ SESSION_SECRET); without both it
// is skipped. Optional fixed port: B25_FS_INTEGRITY_API_PORT. Loopback only, no credentials, nothing deployed.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type * as DbModule from "@workspace/db";

const enabled = process.env.B25_FS_INTEGRITY_HTTP_PROOF === "1" && !!process.env.DATABASE_URL;
const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.join(here, "..");
const SUFFIX = Date.now();
const DOMAIN = `fsintegrity-${SUFFIX}.invalid`;
const EMAIL = `admin@${DOMAIN}`;
const PW = "Fs-Integrity-Proof-Password!";
const PLAIN = Buffer.from("id,name\n".repeat(600));
const PLAIN_SHA = createHash("sha256").update(PLAIN).digest("hex");
const KEY = randomBytes(32);

let dbm: typeof DbModule;
let api: ChildProcess | null = null;
let apiPort = 0;
let apiLog = "";
let root = "";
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
type Resp = { status: number; bytes: number; sha: string; ended: boolean; error: string | null };
function request(method: string, p: string): Promise<Resp> {
  return new Promise((resolve) => {
    const h = createHash("sha256");
    let bytes = 0;
    let ended = false;
    let error: string | null = null;
    let status = 0;
    const req = http.request({ host: "127.0.0.1", port: apiPort, method, path: p, agent: false, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      status = res.statusCode ?? 0;
      res.on("data", (c: Buffer) => { bytes += c.length; h.update(c); });
      res.on("end", () => { ended = true; });
      res.on("close", () => resolve({ status, bytes, sha: h.digest("hex"), ended, error }));
      res.on("error", (e) => { error = String((e as { code?: string }).code || e.message); });
    });
    req.on("error", (e) => { error = error ?? String((e as { code?: string }).code || e.message); resolve({ status, bytes, sha: "", ended, error }); });
    req.setTimeout(15_000, () => { error = "CLIENT_TIMEOUT"; req.destroy(); });
    req.end();
  });
}

/** A native document whose inventory entity is an export run (see the header); `damage` shapes the stored file. */
async function seedObject(damage: "none" | "tampered" | "wrong-key") {
  const { db, documentsTable, documentVersionsTable, exportRunsTable, storageObjectsTable } = dbm;
  const { FsStorageDriver } = await import("../src/storage/fs-driver.js");
  const { tenantKey } = await import("../src/storage/keys.js");
  const id = crypto.randomUUID();
  const reference = `/objects/${id}`;
  const storageKey = tenantKey("document", companyId, id);
  const writer = new FsStorageDriver({ root, key: damage === "wrong-key" ? randomBytes(32) : KEY, chunkSize: 1024 });
  await writer.put(storageKey, PLAIN, { contentType: "text/csv", maxBytes: 1 << 20 });
  if (damage === "tampered") {
    const file = path.join(root, ...storageKey.split("/"));
    const bytes = readFileSync(file);
    bytes[7 + bytes.readUInt16BE(5) + 4] ^= 0xff;
    writeFileSync(file, bytes);
  }
  const [doc] = await db.insert(documentsTable).values({ companyId, entityType: "lead", entityId: 1, name: `fs integrity ${damage}`, category: "other" } as never).returning({ id: documentsTable.id });
  await db.insert(documentVersionsTable).values({ companyId, documentId: doc.id, versionNumber: 1, objectPath: reference, fileName: "f.csv", fileSize: PLAIN.length, mimeType: "text/csv" } as never);
  const [run] = await db.insert(exportRunsTable).values({ companyId, entityType: "contacts", format: "csv", status: "completed", objectPath: null, fileName: `fs-integrity-${damage}.csv`, fileSize: PLAIN.length, rowCount: 1 } as never).returning({ id: exportRunsTable.id });
  await db.insert(storageObjectsTable).values({ id, companyId, kind: "document", entityType: "export_run", entityId: run.id, reference, storageKey, driver: "fs", contentType: "text/csv", sizeBytes: PLAIN.length, sha256: PLAIN_SHA, state: "active" } as never);
  return id;
}

beforeAll(async () => {
  if (!enabled) return;
  dbm = await import("@workspace/db");
  const { hashPassword } = await import("../src/lib/auth.js");
  const { db, companiesTable, subscriptionsTable, usersTable } = dbm;
  root = mkdtempSync(path.join(os.tmpdir(), "lcp-fs-integrity-http-"));
  apiPort = Number(process.env.B25_FS_INTEGRITY_API_PORT) || (await freePort());
  const [c] = await db.insert(companiesTable).values({ name: `FS integrity ${SUFFIX}`, plan: "professional", status: "active" } as never).returning({ id: companiesTable.id });
  companyId = c.id;
  await db.insert(subscriptionsTable).values({ companyId, plan: "professional", status: "active", billingSource: "manual" } as never);
  await db.insert(usersTable).values({ email: EMAIL, passwordHash: hashPassword(PW), name: "FS integrity proof", role: "primary_admin", companyId, isActive: true } as never);
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", PORT: String(apiPort), OBJECT_STORAGE_DRIVER: "fs", OBJECT_STORAGE_FS_ROOT: root, OBJECT_STORAGE_ENCRYPTION_KEY: KEY.toString("hex"), OBJECT_STORAGE_LEGACY_FALLBACK: "false", LOG_LEVEL: "warn" };
  for (const k of ["DEFAULT_OBJECT_STORAGE_BUCKET_ID", "OBJECT_STORAGE_MIRROR", "STORAGE_EMULATOR_HOST"]) delete env[k];
  api = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: pkg, env, stdio: ["ignore", "pipe", "pipe"] });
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
  if (api && api.exitCode === null) await Promise.race([once(api, "close"), sleep(5000)]);
  if (companyId) {
    const { db, documentVersionsTable, documentsTable, exportRunsTable, storageObjectsTable, auditLogsTable, usersTable, sessionsTable, loginAttemptsTable, subscriptionsTable, companiesTable } = dbm;
    await db.delete(storageObjectsTable).where(eq(storageObjectsTable.companyId, companyId));
    await db.delete(documentVersionsTable).where(eq(documentVersionsTable.companyId, companyId));
    await db.delete(documentsTable).where(eq(documentsTable.companyId, companyId));
    await db.delete(exportRunsTable).where(eq(exportRunsTable.companyId, companyId));
    await db.delete(auditLogsTable).where(eq(auditLogsTable.companyId, companyId));
    const users = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.companyId, companyId));
    for (const u of users) await db.delete(sessionsTable).where(eq(sessionsTable.userId, u.id));
    await db.delete(loginAttemptsTable).where(eq(loginAttemptsTable.email, EMAIL));
    await db.delete(usersTable).where(eq(usersTable.companyId, companyId));
    await db.delete(subscriptionsTable).where(eq(subscriptionsTable.companyId, companyId));
    await db.delete(companiesTable).where(eq(companiesTable.id, companyId));
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

const run = enabled ? describe : describe.skip;
run(`fs driver read errors — HTTP route proof: GET /api/files/:id through a real API on the fs driver (node ${process.versions.node})`, () => {
  const alive = async () => {
    expect(api!.exitCode, `API process exited\n${apiLog.slice(-3000)}`).toBeNull();
    expect((await request("GET", "/api/healthz")).status).toBe(200);
    expect(apiLog).not.toMatch(/Unhandled 'error' event|Emitted 'error' event|triggerUncaughtException/);
  };
  /** GET while export_runs is locked (the file-name lookup waits), checking the process mid-request. */
  async function getHoldingFileNameLookup(id: string): Promise<Resp> {
    const { db } = dbm;
    let pending!: Promise<Resp>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE export_runs IN ACCESS EXCLUSIVE MODE`);
      pending = request("GET", `/api/files/${id}`);
      await sleep(800); // before the fix: the object was open and had failed by now, with the route waiting
      expect(api!.exitCode, `API process exited while the route waited\n${apiLog.slice(-3000)}`).toBeNull();
    });
    return pending;
  }

  for (const damage of ["tampered", "wrong-key"] as const) {
    it(`${damage}: the object's read fails while the route waits for its file-name lookup — the API survives, the client gets no file, the next request is served`, async () => {
      const id = await seedObject(damage);
      const r = await getHoldingFileNameLookup(id);
      expect(r.ended && r.status === 200 && r.bytes === PLAIN.length).toBe(false);
      expect(r.bytes).toBe(0);
      await alive();
    }, 60_000);
  }

  it("a healthy object is served exactly (also with the file-name lookup held first)", async () => {
    const id = await seedObject("none");
    const r = await getHoldingFileNameLookup(id);
    expect(r.status).toBe(200);
    expect(r.ended).toBe(true);
    expect(r.sha).toBe(PLAIN_SHA);
    await alive();
  }, 60_000);
});
