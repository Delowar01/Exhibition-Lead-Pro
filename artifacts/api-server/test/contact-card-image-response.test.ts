import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db, contactsTable, mergeHistoryTable, organizationsTable, scansTable } from "@workspace/db";

// Rows written before the write-side check (or by any other path) may hold a
// cardImageUrl of any shape. Older mobile builds request that value WITH the
// session token, so EVERY API response that returns a contact's card image
// returns it only when it is the relative image path of a live scan of the
// contact's own tenant, or an allowed inline image — otherwise null. The rows
// themselves are never rewritten.
// Hostile values are seeded directly in the database. Runs against the LIVE API
// at localhost:80 with the seeded test tenants.

const BASE = "http://localhost:80/api";
const TECHCORP = { email: "admin@techcorp.com", password: "Admin123!" };
const NEXUS = { email: "admin@nexussys.io", password: "Admin123!" };

type Session = { token: string; companyId: number };

async function login(creds: { email: string; password: string }): Promise<Session> {
  const res = await fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(creds) });
  if (!res.ok) throw new Error(`login failed for ${creds.email}: ${res.status}`);
  const body = await res.json();
  return { token: body.token, companyId: body.user.companyId };
}

const headers = (s: Session) => ({ "Content-Type": "application/json", Authorization: `Bearer ${s.token}` });
const call = (s: Session, method: string, path: string, body?: unknown) =>
  fetch(`${BASE}${path}`, { method, headers: headers(s), body: body === undefined ? undefined : JSON.stringify(body) });

const uniq = Date.now().toString(36);
const MARK = `Rsp${uniq}`;
let seq = 0;
const createdContactIds: number[] = [];
const createdScanIds: number[] = [];
const createdHistoryIds: number[] = [];
const createdOrgIds: number[] = [];

const PNG_1PX =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let tech: Session;
let nexus: Session;
let techScan: number;
let deletedTechScan: number;
let nexusScan: number;
let orgId: number;

/** stored value → what a response may carry. */
let cases: Array<{ stored: string; returned: string | null }>;
/** contact id → the value stored in its row. */
const rows = new Map<number, { stored: string; returned: string | null }>();

async function makeScan(companyId: number, deleted = false): Promise<number> {
  const [scan] = await db.insert(scansTable).values({ companyId, status: "completed", deletedAt: deleted ? new Date() : null }).returning();
  createdScanIds.push(scan.id);
  return scan.id;
}

async function seedContact(companyId: number, cardImageUrl: string | null, overrides: Partial<typeof contactsTable.$inferInsert> = {}) {
  seq += 1;
  const lastName = `${MARK}n${seq}`;
  const [c] = await db
    .insert(contactsTable)
    .values({
      companyId,
      firstName: "Resp",
      lastName,
      fullName: `Resp ${lastName}`,
      email: `resp-${uniq}-${seq}@x.example`,
      tags: JSON.stringify([]),
      status: "new",
      cardImageUrl,
      ...overrides,
    })
    .returning();
  createdContactIds.push(c.id);
  return c;
}

beforeAll(async () => {
  const health = await fetch(`${BASE}/healthz`);
  expect(health.ok, `API not healthy at ${BASE}/healthz`).toBe(true);
  tech = await login(TECHCORP);
  nexus = await login(NEXUS);
  expect(tech.companyId).not.toBe(nexus.companyId);
  techScan = await makeScan(tech.companyId);
  deletedTechScan = await makeScan(tech.companyId, true);
  nexusScan = await makeScan(nexus.companyId);
  const [org] = await db.insert(organizationsTable).values({ companyId: tech.companyId, name: `Org ${MARK}`, normalizedName: `org ${MARK.toLowerCase()}` }).returning();
  createdOrgIds.push(org.id);
  orgId = org.id;

  cases = [
    // hostile: another host, a scheme, a lookalike path, another tenant's scan, a deleted or missing scan
    { stored: "@attacker.example/x.jpg", returned: null },
    { stored: "https://attacker.example/pixel.png", returned: null },
    { stored: "//attacker.example/api/scans/1/image", returned: null },
    { stored: ".attacker.example/api/scans/1/image", returned: null },
    { stored: "javascript:alert(1)", returned: null },
    { stored: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", returned: null },
    { stored: `/api/scans/${techScan}/image?x=1`, returned: null },
    { stored: `/api/scans/${nexusScan}/image`, returned: null },
    { stored: `/api/scans/${deletedTechScan}/image`, returned: null },
    { stored: "/api/scans/2147483647/image", returned: null },
    { stored: "", returned: null },
    // allowed: the tenant's own live scan image, an inline png
    { stored: `/api/scans/${techScan}/image`, returned: `/api/scans/${techScan}/image` },
    { stored: PNG_1PX, returned: PNG_1PX },
  ];
  for (const c of cases) {
    const row = await seedContact(tech.companyId, c.stored, { organizationId: orgId });
    rows.set(row.id, c);
  }
});

afterAll(async () => {
  if (createdHistoryIds.length) await db.delete(mergeHistoryTable).where(inArray(mergeHistoryTable.id, createdHistoryIds));
  if (createdContactIds.length) await db.delete(mergeHistoryTable).where(inArray(mergeHistoryTable.primaryId, createdContactIds));
  if (createdContactIds.length) await db.delete(contactsTable).where(inArray(contactsTable.id, createdContactIds));
  if (createdScanIds.length) await db.delete(scansTable).where(inArray(scansTable.id, createdScanIds));
  if (createdOrgIds.length) await db.delete(organizationsTable).where(inArray(organizationsTable.id, createdOrgIds));
});

function expectGuarded(list: Array<{ id: number; cardImageUrl?: string | null }>, where: string) {
  let seen = 0;
  for (const c of list) {
    const expected = rows.get(c.id);
    if (!expected) continue;
    seen += 1;
    expect(c.cardImageUrl ?? null, `${where}: contact ${c.id} stored ${JSON.stringify(expected.stored.slice(0, 60))}`).toBe(expected.returned);
  }
  return seen;
}

describe("every contact response returns a stored card image only in an allowed form of the contact's own tenant", () => {
  it("GET /contacts/:id", async () => {
    for (const [id, c] of rows) {
      const res = await call(tech, "GET", `/contacts/${id}`);
      expect(res.status).toBe(200);
      expect((await res.json()).cardImageUrl ?? null, c.stored.slice(0, 60)).toBe(c.returned);
    }
  });

  it("GET /contacts (list, search)", async () => {
    const res = await call(tech, "GET", `/contacts?search=${MARK}&limit=200`);
    expect(res.status).toBe(200);
    expect(expectGuarded((await res.json()).contacts, "list")).toBe(rows.size);
  });

  it("POST /search/contacts (advanced search)", async () => {
    const res = await call(tech, "POST", "/search/contacts", { combinator: "AND", conditions: [{ field: "name", operator: "contains", value: MARK }], limit: 200 });
    expect(res.status).toBe(200);
    expect(expectGuarded((await res.json()).contacts, "search")).toBe(rows.size);
  });

  it("GET /organizations/:id/contacts", async () => {
    const res = await call(tech, "GET", `/organizations/${orgId}/contacts`);
    expect(res.status).toBe(200);
    expect(expectGuarded((await res.json()).contacts, "organization")).toBe(rows.size);
  });

  it("PATCH /contacts/:id (the update result)", async () => {
    for (const [id, c] of rows) {
      const res = await call(tech, "PATCH", `/contacts/${id}`, { jobTitle: "Checked" });
      expect(res.status).toBe(200);
      expect((await res.json()).cardImageUrl ?? null, c.stored.slice(0, 60)).toBe(c.returned);
    }
  });

  it("GET /contacts/duplicates (linked and similarity groups)", async () => {
    const hostile = "@attacker.example/dup.jpg";
    const original = await seedContact(tech.companyId, hostile, { email: `dup-${uniq}@x.example` });
    const linked = await seedContact(tech.companyId, `/api/scans/${nexusScan}/image`, { duplicateOfId: original.id, email: `dup-l-${uniq}@x.example` });
    const twinA = await seedContact(tech.companyId, "https://attacker.example/twin.png", { email: `twin-${uniq}@x.example` });
    const twinB = await seedContact(tech.companyId, `/api/scans/${techScan}/image`, { email: `twin-${uniq}@x.example` });
    for (const [id, stored, returned] of [
      [original.id, hostile, null],
      [linked.id, `/api/scans/${nexusScan}/image`, null],
      [twinA.id, "https://attacker.example/twin.png", null],
      [twinB.id, `/api/scans/${techScan}/image`, `/api/scans/${techScan}/image`],
    ] as const) rows.set(id, { stored, returned });

    const res = await call(tech, "GET", "/contacts/duplicates");
    expect(res.status).toBe(200);
    const groups = (await res.json()).groups as Array<{ contacts: Array<{ id: number; cardImageUrl?: string | null }> }>;
    const members = groups.flatMap((g) => g.contacts);
    const ours = members.filter((m) => [original.id, linked.id, twinA.id, twinB.id].includes(m.id));
    expect(new Set(ours.map((m) => m.id))).toEqual(new Set([original.id, linked.id, twinA.id, twinB.id]));
    expectGuarded(ours, "duplicates");
  });

  it("POST /contacts 409 existing_contact_found: the matched contact is returned guarded, nothing is created", async () => {
    const existing = await seedContact(tech.companyId, "@attacker.example/match.jpg", { email: `match-${uniq}@x.example`, mobile: "+971500000123" });
    const before = await db.select({ id: contactsTable.id }).from(contactsTable).where(eq(contactsTable.companyId, tech.companyId));
    const res = await call(tech, "POST", "/contacts", { firstName: "Resp", lastName: existing.lastName, email: `match-${uniq}@x.example`, mobile: "+971500000123" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("existing_contact_found");
    expect(body.contact.id).toBe(existing.id);
    expect(body.contact.cardImageUrl ?? null).toBeNull();
    const after = await db.select({ id: contactsTable.id }).from(contactsTable).where(eq(contactsTable.companyId, tech.companyId));
    expect(after.length).toBe(before.length);
  });

  it("POST /contacts/merge (the merge result) — the surviving row keeps its stored value", async () => {
    const primary = await seedContact(tech.companyId, "https://attacker.example/primary.png");
    const dup = await seedContact(tech.companyId, null);
    const res = await call(tech, "POST", "/contacts/merge", { primaryId: primary.id, duplicateIds: [dup.id] });
    expect(res.status).toBe(200);
    expect((await res.json()).cardImageUrl ?? null).toBeNull();
    const [p] = await db.select().from(contactsTable).where(eq(contactsTable.id, primary.id));
    expect(p.cardImageUrl).toBe("https://attacker.example/primary.png");
  });

  it("GET /contacts/merge-history: a recorded card-image choice follows the same rule; the history is not changed", async () => {
    const choices = [
      { cardImageUrl: "@attacker.example/history.jpg", jobTitle: "Kept" },
      { cardImageUrl: `/api/scans/${nexusScan}/image` },
      { cardImageUrl: `/api/scans/${techScan}/image` },
      { cardImageUrl: 42 },
      { jobTitle: "No image choice" },
    ];
    const inserted = await db
      .insert(mergeHistoryTable)
      .values(choices.map((c) => ({ companyId: tech.companyId, entityType: "contact", primaryId: 0, mergedIds: "[]", fieldChoices: JSON.stringify(c) })))
      .returning();
    createdHistoryIds.push(...inserted.map((r) => r.id));

    const res = await call(tech, "GET", "/contacts/merge-history?limit=200");
    expect(res.status).toBe(200);
    const entries = (await res.json()).entries as Array<{ id: number; fieldChoices: Record<string, unknown> | null }>;
    const byId = new Map(entries.map((e) => [e.id, e.fieldChoices]));
    const [hostile, foreign, own, notText, none] = inserted.map((r) => byId.get(r.id));
    expect(hostile).toEqual({ cardImageUrl: null, jobTitle: "Kept" });
    expect(foreign).toEqual({ cardImageUrl: null });
    expect(own).toEqual({ cardImageUrl: `/api/scans/${techScan}/image` });
    expect(notText).toEqual({ cardImageUrl: null });
    expect(none).toEqual({ jobTitle: "No image choice" });

    const stored = await db.select().from(mergeHistoryTable).where(inArray(mergeHistoryTable.id, createdHistoryIds));
    for (const row of stored) {
      const index = inserted.findIndex((r) => r.id === row.id);
      expect(row.fieldChoices).toBe(JSON.stringify(choices[index]));
    }
  });

  it("the other tenant cannot read any of these contacts at all (404)", async () => {
    const [id] = [...rows.keys()];
    const res = await call(nexus, "GET", `/contacts/${id}`);
    expect(res.status).toBe(404);
  });

  it("no row was rewritten: every stored value is exactly as seeded", async () => {
    const stored = await db.select({ id: contactsTable.id, cardImageUrl: contactsTable.cardImageUrl }).from(contactsTable).where(inArray(contactsTable.id, [...rows.keys()]));
    expect(stored.length).toBe(rows.size);
    for (const r of stored) expect(r.cardImageUrl, `contact ${r.id}`).toBe(rows.get(r.id)!.stored);
  });
});
