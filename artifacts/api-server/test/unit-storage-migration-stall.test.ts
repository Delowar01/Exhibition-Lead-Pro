// migrate-storage --copy — a source transfer that stops delivering (neither a byte, an end nor an error) is
// bounded: the attempt fails with STORAGE_UNAVAILABLE / TRANSFER_STALLED, its temporary file is removed and the run
// reaches its summary. Unbounded, such a stall (the provider SDK resets its process-wide connection pool whenever one
// download fails or is torn down; a download mid-body on it then neither ends nor errors) kept the run from ever
// producing its summary, and the command exited 0 — its "complete" code — once nothing else held the process.
//
// The bound never destroys a source (that would reset the provider pool again and stall the next copy in flight):
// a stalled source is detached, a source whose target refused the write is drained to its end. Rows that stalled
// are copied again, alone, at the end of the run; only that outcome is counted (summary.retried says how many).
//
// Deterministic: in-memory source streams, the real encrypted filesystem target on a temporary root, an in-memory
// inventory. Margins: a 1 s idle bound against 40 ms chunk gaps (25x). The real-SDK proofs are the
// "migrate-concurrent" / "migrate-cascade" scenarios of b25-gcs-sdk-integrity.test.ts.
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InsertStorageObject, StorageObjectRow } from "@workspace/db";
import { StorageError, readAll, type ObjectHead, type ObjectStream, type PutOptions, type PutResult, type StorageDriver } from "../src/storage/contract.js";
import { FsStorageDriver } from "../src/storage/fs-driver.js";
import { tenantKey, type StorageKind } from "../src/storage/keys.js";
import { RETRY_BUDGET_MS, SOURCE_IDLE_MS, runMigration, type InventoryAdapter, type MigrationCandidate, type MigrationSummary } from "../src/storage/migration.js";

const LIMITS: Record<StorageKind, number> = { document: 1 << 20, export: 1 << 20, report: 1 << 20, scan_image: 1 << 20, branding_logo: 1 << 20 };
const IDLE = 1000;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const HEALTHY = Buffer.from("id,name\n1,healthy\n");
const SLOW = Buffer.alloc(6 * 1024, 3);

const stalledMidBody = () => {
  const s = new PassThrough();
  s.write(Buffer.from("id,name\n1,par")); // some bytes, then neither an end nor an error, ever
  return s;
};
const slowSteady = () => {
  // a chunk every 40 ms, 240 ms in all: never idle for long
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
};

/** 1 MiB in 64 KiB chunks, honouring backpressure: far more than the stream buffers hold, so it ends only if read. */
const LARGE_TOTAL = 1024 * 1024;
const largeBackpressured = () => {
  let sent = 0;
  return new Readable({
    read() {
      while (sent < LARGE_TOTAL) {
        sent += 64 * 1024;
        if (!this.push(Buffer.alloc(64 * 1024, 7))) return;
      }
      this.push(null);
    },
  });
};

/** Legacy source whose streams the test shapes per key and attempt; records every stream it handed out. */
class ShapedSource implements StorageDriver {
  readonly kind = "gcs" as const;
  handed = new Map<string, Readable[]>();
  constructor(private readonly shapes: Record<string, (attempt: number) => Readable>) {}
  async head(key: string): Promise<ObjectHead | null> {
    return this.shapes[key] ? { sizeBytes: null, contentType: "text/csv" } : null;
  }
  async getStream(key: string): Promise<ObjectStream> {
    const list = this.handed.get(key) ?? [];
    const stream = this.shapes[key](list.length + 1);
    list.push(stream);
    this.handed.set(key, list);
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

const shapes: Record<string, (attempt: number) => Readable> = {
  "gs://b/healthy": () => Readable.from([HEALTHY]),
  "gs://b/stalled-mid-body": stalledMidBody,
  "gs://b/silent": () => new PassThrough(), // nothing at all, ever (no response)
  "gs://b/slow-steady": slowSteady,
  "gs://b/large": largeBackpressured,
  // the collateral case: stalled while other copies were in flight, healthy when copied again alone
  "gs://b/stalled-once": (attempt) => (attempt === 1 ? stalledMidBody() : Readable.from([HEALTHY])),
  // the source's own failure (e.g. the SDK's checksum failure) still reaches the copy unchanged through the bound
  "gs://b/source-error": () => {
    const s = new PassThrough();
    s.write(Buffer.from("id,name\n"));
    setTimeout(() => s.destroy(new StorageError("STORAGE_INTEGRITY", undefined, undefined, "PROVIDER_CHECKSUM_MISMATCH")), 20);
    return s;
  },
};

function inventory() {
  const rows = new Map<string, StorageObjectRow>();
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
function outcomeOf(summary: MigrationSummary, rows: Map<string, StorageObjectRow>) {
  return (legacyKey: string) => {
    const row = [...rows.values()].find((r) => r.legacyKey === legacyKey)!;
    const problem = summary.problems.find((p) => p.objectId === row.id);
    return { driver: row.driver, sha256: row.sha256, result: problem ? `${problem.status}:${problem.code}:${problem.reason ?? "-"}` : "copied", storageKey: row.storageKey };
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "lcp-migration-stall-"));
  target = new FsStorageDriver({ root, key: randomBytes(32) });
  await target.init();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("migrate-storage --copy — stalled source transfers are bounded, detached and copied again alone", () => {
  it("all shapes in flight together: healthy, slow-but-steady and stalled-once rows are copied; stalled and silent rows fail with TRANSFER_STALLED after one retry; a source error keeps its code and reason; summary, no temporary file", async () => {
    const source = new ShapedSource(shapes);
    const { rows, adapter } = inventory();
    const keys = Object.keys(shapes).filter((k) => k !== "gs://b/large");
    const started = Date.now();
    const summary = await runMigration({ mode: "copy", source, target, inventory: adapter, discover: async () => ({ candidates: keys.map((k, i) => candidate(k, i + 1)), unattributable: 0 }), limits: LIMITS, concurrency: keys.length, sourceIdleMs: IDLE, newId });
    expect(Date.now() - started).toBeLessThan(IDLE * 3 + 5000); // one concurrent pass + two lone retries of one idle period each
    expect(summary.complete).toBe(false);
    expect(summary.processed).toBe(6);
    expect(summary.retried).toBe(3); // stalled-mid-body, silent, stalled-once
    expect(summary.retrySkipped).toBe(0); // the derived budget (3 rows × 1 s) covers one lone retry each
    expect(summary.counts.copied).toBe(3);
    expect(summary.counts.failed).toBe(3);
    expect(summary.problems).toHaveLength(3); // each row counted once, with its final outcome
    const outcome = outcomeOf(summary, rows);
    expect(outcome("gs://b/stalled-mid-body")).toMatchObject({ driver: "gcs", result: "failed:STORAGE_UNAVAILABLE:TRANSFER_STALLED" });
    expect(outcome("gs://b/silent")).toMatchObject({ driver: "gcs", result: "failed:STORAGE_UNAVAILABLE:TRANSFER_STALLED" });
    expect(outcome("gs://b/source-error")).toMatchObject({ driver: "gcs", result: "failed:STORAGE_INTEGRITY:PROVIDER_CHECKSUM_MISMATCH" });
    expect(outcome("gs://b/healthy")).toMatchObject({ driver: "fs", sha256: sha(HEALTHY), result: "copied" });
    expect(outcome("gs://b/slow-steady")).toMatchObject({ driver: "fs", sha256: sha(SLOW), result: "copied" });
    expect(outcome("gs://b/stalled-once")).toMatchObject({ driver: "fs", sha256: sha(HEALTHY), result: "copied" });
    expect(source.handed.get("gs://b/stalled-once")).toHaveLength(2);
    expect(source.handed.get("gs://b/healthy")).toHaveLength(1); // only stalled rows are retried
    expect(source.handed.get("gs://b/source-error")).toHaveLength(1);
    // stalled transfers are detached and paused — never destroyed (a provider stream's teardown resets its pool)
    for (const s of [...source.handed.get("gs://b/stalled-mid-body")!, ...source.handed.get("gs://b/silent")!]) {
      expect(s.destroyed).toBe(false);
      expect(s.isPaused()).toBe(true);
    }
    const f = await files();
    expect(f.tmp).toEqual([]);
    expect(f.published).toHaveLength(3);
    const back = await readAll((await target.getStream(outcome("gs://b/stalled-once").storageKey, { maxBytes: 1 << 20 })).stream, 1 << 20);
    expect(back.equals(HEALTHY)).toBe(true);
  }, 30_000);

  it("a target that refuses the write before reading anything: the source — 1 MiB, far beyond the stream buffers — is drained to its end (not torn down, not left open), the row fails with the target's code", async () => {
    class RefusingTarget extends FsStorageDriver {
      override async put(_key: string, _src: Readable | Buffer, _opts: PutOptions & { allowOverwrite?: boolean }): Promise<PutResult> {
        throw new StorageError("STORAGE_CONFLICT");
      }
    }
    const refusing = new RefusingTarget({ root, key: randomBytes(32) });
    const source = new ShapedSource(shapes);
    const { rows, adapter } = inventory();
    const summary = await runMigration({ mode: "copy", source, target: refusing, inventory: adapter, discover: async () => ({ candidates: [candidate("gs://b/large", 1)], unattributable: 0 }), limits: { ...LIMITS, export: 2 << 20 }, sourceIdleMs: IDLE, newId });
    expect(outcomeOf(summary, rows)("gs://b/large").result).toBe("failed:STORAGE_CONFLICT:-");
    const handed = source.handed.get("gs://b/large")![0];
    const t = Date.now();
    // well inside the 1 s idle bound: without the release the source sits paused at its buffers until the bound
    // detaches it, never ended
    while (!handed.readableEnded && Date.now() - t < 600) await new Promise((r) => setTimeout(r, 10));
    expect(handed.readableEnded).toBe(true); // drained to its end: the provider connection is released cleanly
    expect(handed.destroyed).toBe(true); // ended normally (auto-destroy after end), not torn down mid-transfer
  }, 30_000);

  it("the source read-back of the adopt path (a target object already exists) is bounded the same way, and the row is never adopted on an unproven source", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    const c = candidate("gs://b/stalled-mid-body", 1);
    const { adapter, rowFor, rows } = inventory();
    const row = rowFor(id, c, tenantKey("export", 1, id));
    rows.set(id, row);
    await target.put(row.storageKey, HEALTHY, { contentType: "text/csv", maxBytes: 1 << 20 }); // a previous run's copy
    const source = new ShapedSource(shapes);
    const summary = await runMigration({ mode: "copy", source, target, inventory: adapter, discover: async () => ({ candidates: [c], unattributable: 0 }), limits: LIMITS, sourceIdleMs: IDLE, newId });
    expect(summary.processed).toBe(1);
    expect(summary.retried).toBe(1);
    expect(summary.problems.map((p) => `${p.status}:${p.code}:${p.reason}`)).toEqual(["failed:STORAGE_UNAVAILABLE:TRANSFER_STALLED"]);
    expect(rows.get(id)!.driver).toBe("gcs");
  }, 30_000);

  it("the lone retry pass is bounded: within a 1.5 s budget two of three stalled rows are retried, the third keeps its TRANSFER_STALLED failure without a retry, and the run reaches its summary", async () => {
    const stalledShapes: Record<string, (attempt: number) => Readable> = { "gs://b/stall-a": stalledMidBody, "gs://b/stall-b": stalledMidBody, "gs://b/stall-c": () => new PassThrough() };
    const source = new ShapedSource(stalledShapes);
    const { rows, adapter } = inventory();
    const keys = Object.keys(stalledShapes);
    const started = Date.now();
    const summary = await runMigration({ mode: "copy", source, target, inventory: adapter, discover: async () => ({ candidates: keys.map((k, i) => candidate(k, i + 1)), unattributable: 0 }), limits: LIMITS, concurrency: 3, sourceIdleMs: IDLE, retryBudgetMs: 1500, newId });
    const elapsed = Date.now() - started;
    expect(summary.retried).toBe(2); // retries start at ~0 s and ~1 s into the pass; the third would start at ~2 s
    expect(summary.retrySkipped).toBe(1);
    expect(summary.counts.failed).toBe(3);
    expect(summary.problems.map((p) => `${p.status}:${p.code}:${p.reason}`)).toEqual(Array(3).fill("failed:STORAGE_UNAVAILABLE:TRANSFER_STALLED"));
    const outcome = outcomeOf(summary, rows);
    for (const k of keys) expect(outcome(k).driver).toBe("gcs");
    expect(source.handed.get("gs://b/stall-c")).toHaveLength(1); // the last row by id was not retried
    expect(elapsed).toBeLessThan(IDLE + 1500 + IDLE + 2000); // first pass + budget + at most one retry in flight
  }, 30_000);

  it("a retry budget of 0 disables the lone retry pass: stalled rows fail at once with TRANSFER_STALLED", async () => {
    const source = new ShapedSource({ "gs://b/stall-a": stalledMidBody });
    const { adapter } = inventory();
    const summary = await runMigration({ mode: "copy", source, target, inventory: adapter, discover: async () => ({ candidates: [candidate("gs://b/stall-a", 1)], unattributable: 0 }), limits: LIMITS, sourceIdleMs: IDLE, retryBudgetMs: 0, newId });
    expect(summary.retried).toBe(0);
    expect(summary.retrySkipped).toBe(1);
    expect(summary.problems.map((p) => p.reason)).toEqual(["TRANSFER_STALLED"]);
    expect(source.handed.get("gs://b/stall-a")).toHaveLength(1);
  }, 30_000);

  it("the bound is validated: an integer from 1 s to 1 h (default 60 s, re-armed by every chunk)", async () => {
    expect(SOURCE_IDLE_MS).toBe(60_000);
    const { adapter } = inventory();
    for (const bad of [0, -1, 999, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 3_600_001]) {
      await expect(runMigration({ mode: "copy", source: new ShapedSource(shapes), target, inventory: adapter, discover: async () => ({ candidates: [], unattributable: 0 }), limits: LIMITS, sourceIdleMs: bad })).rejects.toThrow(/sourceIdleMs/);
    }
    const ok = await runMigration({ mode: "copy", source: new ShapedSource(shapes), target, inventory: adapter, discover: async () => ({ candidates: [], unattributable: 0 }), limits: LIMITS, sourceIdleMs: 1000 });
    expect(ok.retried).toBe(0);
  });

  it("the retry budget is validated: an integer from 0 to 24 h (default 30 min)", async () => {
    expect(RETRY_BUDGET_MS).toBe(30 * 60_000);
    const { adapter } = inventory();
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 24 * 3_600_000 + 1]) {
      await expect(runMigration({ mode: "copy", source: new ShapedSource(shapes), target, inventory: adapter, discover: async () => ({ candidates: [], unattributable: 0 }), limits: LIMITS, retryBudgetMs: bad })).rejects.toThrow(/retryBudgetMs/);
    }
    const ok = await runMigration({ mode: "copy", source: new ShapedSource(shapes), target, inventory: adapter, discover: async () => ({ candidates: [], unattributable: 0 }), limits: LIMITS, retryBudgetMs: 0 });
    expect(ok.retrySkipped).toBe(0);
  });
});
