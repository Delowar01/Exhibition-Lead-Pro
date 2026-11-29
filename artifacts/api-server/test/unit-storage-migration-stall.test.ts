// migrate-storage --copy — a source transfer that stops delivering (neither a byte, an end nor an error) is
// bounded: the row fails with STORAGE_UNAVAILABLE, its temporary file is removed and the run reaches its summary.
// Unbounded, such a stall (the provider SDK resets its process-wide connection pool whenever one download fails or is
// cancelled; a download mid-body on it then neither ends nor errors) kept the run from ever producing its summary,
// and the command exited 0 — its "complete" code — once nothing else held the process. Deterministic: in-memory
// source streams, the real encrypted filesystem target on a temporary root, an in-memory inventory. The real-SDK
// proof is the "migrate-concurrent" scenario of b25-gcs-sdk-integrity.test.ts.
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InsertStorageObject, StorageObjectRow } from "@workspace/db";
import { StorageError, readAll, type ObjectHead, type ObjectStream, type StorageDriver } from "../src/storage/contract.js";
import { FsStorageDriver } from "../src/storage/fs-driver.js";
import { tenantKey, type StorageKind } from "../src/storage/keys.js";
import { SOURCE_IDLE_MS, runMigration, type InventoryAdapter, type MigrationCandidate } from "../src/storage/migration.js";

const LIMITS: Record<StorageKind, number> = { document: 1 << 20, export: 1 << 20, report: 1 << 20, scan_image: 1 << 20, branding_logo: 1 << 20 };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const HEALTHY = Buffer.from("id,name\n1,healthy\n");
const SLOW = Buffer.alloc(6 * 1024, 3);

/** Legacy source whose streams the test shapes per key; records every stream it handed out. */
class ShapedSource implements StorageDriver {
  readonly kind = "gcs" as const;
  handed = new Map<string, Readable>();
  constructor(private readonly shapes: Record<string, () => Readable>) {}
  async head(key: string): Promise<ObjectHead | null> {
    return this.shapes[key] ? { sizeBytes: null, contentType: "text/csv" } : null;
  }
  async getStream(key: string): Promise<ObjectStream> {
    const stream = this.shapes[key]();
    this.handed.set(key, stream);
    return { stream, sizeBytes: null, contentType: "text/csv" };
  }
  async exists(key: string): Promise<boolean> {
    return !!this.shapes[key];
  }
  async put(): Promise<never> {
    throw new Error("the migration never writes to its source");
  }
  async delete(): Promise<never> {
    throw new Error("the migration never deletes from its source");
  }
  async probe(): Promise<void> {}
}

const shapes: Record<string, () => Readable> = {
  "gs://b/healthy": () => Readable.from([HEALTHY]),
  // the SDK's stalled download: some bytes, then neither an end nor an error, ever
  "gs://b/stalled-mid-body": () => {
    const s = new PassThrough();
    s.write(Buffer.from("id,name\n1,par"));
    return s;
  },
  // nothing at all, ever (no response)
  "gs://b/silent": () => new PassThrough(),
  // slow but steady: a chunk every 40 ms, 240 ms in all — longer than the idle bound, never idle that long
  "gs://b/slow-steady": () => {
    const s = new PassThrough();
    let i = 0;
    const tick = () => {
      if (s.destroyed) return;
      s.write(SLOW.subarray(i * 1024, (i + 1) * 1024));
      if (++i < 6) setTimeout(tick, 40);
      else s.end();
    };
    setTimeout(tick, 40);
    return s;
  },
  // the source's own failure (e.g. the SDK's checksum failure) still reaches the copy unchanged through the bound
  "gs://b/source-error": () => {
    const s = new PassThrough();
    s.write(Buffer.from("id,name\n"));
    setTimeout(() => s.destroy(new StorageError("STORAGE_INTEGRITY", undefined, undefined, "PROVIDER_CHECKSUM_MISMATCH")), 20);
    return s;
  },
};

function inventory(initial: StorageObjectRow[] = []) {
  const rows = new Map<string, StorageObjectRow>(initial.map((r) => [r.id, r]));
  const rowFor = (id: string, c: MigrationCandidate, storageKey: string) => {
    const now = new Date();
    return { id, companyId: c.companyId, kind: c.kind, entityType: c.entityType, entityId: c.entityId, reference: c.reference, storageKey, driver: "gcs", legacyKey: c.legacyKey, contentType: "text/csv", sizeBytes: null, sha256: null, state: "active", mirrorState: null, mirrorKey: null, leaseToken: null, leaseExpiresAt: null, lastError: null, createdAt: now, updatedAt: now, deletedAt: null } as unknown as StorageObjectRow;
  };
  const adapter: InventoryAdapter = {
    async findByReference(companyId, kind, reference) {
      return [...rows.values()].find((r) => r.companyId === companyId && r.kind === kind && r.reference === reference) ?? null;
    },
    async register(c, { id, storageKey }) {
      const row = rowFor(id, c, storageKey);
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
  return { rows, adapter, rowFor };
}
const candidate = (legacyKey: string, entityId: number): MigrationCandidate => ({ companyId: 1, kind: "export", entityType: "export_run", entityId, reference: `/objects/exports/${legacyKey.slice(7)}`, legacyKey, contentType: "text/csv" });
let seq = 0;
const newId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

let root = "";
let target: FsStorageDriver;
async function files(): Promise<{ published: string[]; tmp: string[] }> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(path.join(d, e.name));
      else out.push(e.name);
    }
  };
  await walk(root);
  return { published: out.filter((f) => !f.startsWith(".tmp-")), tmp: out.filter((f) => f.startsWith(".tmp-")) };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "lcp-migration-stall-"));
  target = new FsStorageDriver({ root, key: randomBytes(32) });
  await target.init();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("migrate-storage --copy — stalled source transfers are bounded", () => {
  it("stalled and silent sources fail their rows within the idle bound; slow-but-steady and healthy sources are copied; a source error keeps its code; the run reaches its summary with no temporary file left", async () => {
    const source = new ShapedSource(shapes);
    const { rows, adapter } = inventory();
    const keys = Object.keys(shapes);
    const started = Date.now();
    const summary = await runMigration({ mode: "copy", source, target, inventory: adapter, discover: async () => ({ candidates: keys.map((k, i) => candidate(k, i + 1)), unattributable: 0 }), limits: LIMITS, concurrency: keys.length, sourceIdleMs: 120, newId });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(summary.complete).toBe(false);
    expect(summary.processed).toBe(5);
    expect(summary.counts.copied).toBe(2);
    expect(summary.counts.failed).toBe(3);
    const outcome = (legacyKey: string) => {
      const row = [...rows.values()].find((r) => r.legacyKey === legacyKey)!;
      const problem = summary.problems.find((p) => p.objectId === row.id);
      return { driver: row.driver, sha256: row.sha256, result: problem ? `${problem.status}:${problem.code}` : "copied", storageKey: row.storageKey };
    };
    expect(outcome("gs://b/stalled-mid-body")).toMatchObject({ driver: "gcs", result: "failed:STORAGE_UNAVAILABLE" });
    expect(outcome("gs://b/silent")).toMatchObject({ driver: "gcs", result: "failed:STORAGE_UNAVAILABLE" });
    expect(outcome("gs://b/source-error")).toMatchObject({ driver: "gcs", result: "failed:STORAGE_INTEGRITY" });
    expect(outcome("gs://b/healthy")).toMatchObject({ driver: "fs", sha256: sha(HEALTHY), result: "copied" });
    expect(outcome("gs://b/slow-steady")).toMatchObject({ driver: "fs", sha256: sha(SLOW), result: "copied" });
    // the stalled source transfers were torn down, not left open
    expect(source.handed.get("gs://b/stalled-mid-body")!.destroyed).toBe(true);
    expect(source.handed.get("gs://b/silent")!.destroyed).toBe(true);
    const f = await files();
    expect(f.tmp).toEqual([]);
    expect(f.published).toHaveLength(2);
    const back = await readAll((await target.getStream(outcome("gs://b/healthy").storageKey, { maxBytes: 1 << 20 })).stream, 1 << 20);
    expect(back.equals(HEALTHY)).toBe(true);
  });

  it("the source read-back of the adopt path (a target object already exists) is bounded the same way", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    const c = candidate("gs://b/stalled-mid-body", 1);
    const { adapter, rowFor, rows } = inventory();
    const row = rowFor(id, c, tenantKey("export", 1, id));
    rows.set(id, row);
    await target.put(row.storageKey, HEALTHY, { contentType: "text/csv", maxBytes: 1 << 20 }); // a previous run's copy
    const source = new ShapedSource(shapes);
    const summary = await runMigration({ mode: "copy", source, target, inventory: adapter, discover: async () => ({ candidates: [c], unattributable: 0 }), limits: LIMITS, sourceIdleMs: 120, newId });
    expect(summary.processed).toBe(1);
    expect(summary.problems.map((p) => `${p.status}:${p.code}`)).toEqual(["failed:STORAGE_UNAVAILABLE"]);
    expect(rows.get(id)!.driver).toBe("gcs"); // never adopted on an unproven source
    expect(source.handed.get("gs://b/stalled-mid-body")!.destroyed).toBe(true);
  });

  it("the default bound is generous (60 s): only a transfer that delivers nothing for a full minute is failed", () => {
    expect(SOURCE_IDLE_MS).toBe(60_000);
  });
});
