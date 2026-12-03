import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq, inArray, like } from "drizzle-orm";
import { db, contactsTable, scansTable, usersTable } from "@workspace/db";
import { createContact } from "../src/services/contacts.service.js";
import { loadAuthUserById } from "../src/middlewares/requireAuth.js";

// A card is saved once. POST /contacts with a scanId that already names a live
// contact of the tenant answers 409 scan_already_saved with that contact: no
// second contact, no re-linking of the scan (an earlier save whose answer was
// lost, a second tap, another device). Recording the capture on that very
// contact again (add_interaction to it) stays allowed. Another tenant's scan is
// still refused as before (400), never answered with the other tenant's contact.
// Runs against the LIVE API at localhost:80 with the seeded test tenants; the
// concurrency case calls the service in-process on the same real PostgreSQL,
// with an awaited barrier (no sleeps), like b20c3-checkout-fence.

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

const uniq = Date.now().toString(36);
const MARK = `Lnk${uniq}`;
let seq = 0;
const createdScanIds: number[] = [];

async function postContact(s: Session, body: Record<string, unknown>) {
  seq += 1;
  return fetch(`${BASE}/contacts`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.token}` },
    body: JSON.stringify({ firstName: "Link", lastName: `${MARK}n${seq}`, email: `link-${uniq}-${seq}@x.example`, ...body }),
  });
}

async function makeScan(companyId: number): Promise<number> {
  const [scan] = await db.insert(scansTable).values({ companyId, status: "completed" }).returning();
  createdScanIds.push(scan.id);
  return scan.id;
}

const scanContact = async (id: number) => (await db.select().from(scansTable).where(eq(scansTable.id, id)))[0]?.contactId ?? null;
const ourContacts = () => db.select({ id: contactsTable.id }).from(contactsTable).where(like(contactsTable.lastName, `${MARK}%`));

let tech: Session;
let nexus: Session;

beforeAll(async () => {
  const health = await fetch(`${BASE}/healthz`);
  expect(health.ok, `API not healthy at ${BASE}/healthz`).toBe(true);
  tech = await login(TECHCORP);
  nexus = await login(NEXUS);
  expect(tech.companyId).not.toBe(nexus.companyId);
});

afterAll(async () => {
  const ids = (await ourContacts()).map((c) => c.id);
  if (createdScanIds.length) await db.delete(scansTable).where(inArray(scansTable.id, createdScanIds));
  if (ids.length) await db.delete(scansTable).where(inArray(scansTable.contactId, ids));
  if (ids.length) await db.delete(contactsTable).where(inArray(contactsTable.id, ids));
});

describe("POST /contacts — a scan is saved as a contact once", () => {
  let scanId: number;
  let firstId: number;

  it("the first save creates the contact and links the scan (the web and mobile save, unchanged)", async () => {
    scanId = await makeScan(tech.companyId);
    const res = await postContact(tech, { scanId, cardImageUrl: `/api/scans/${scanId}/image` });
    expect(res.status).toBe(201);
    const body = await res.json();
    firstId = body.id;
    expect(body.cardImageUrl).toBe(`/api/scans/${scanId}/image`);
    expect(await scanContact(scanId)).toBe(firstId);
  });

  it("a second save of the same scan: 409 scan_already_saved with that contact; nothing created, nothing re-linked", async () => {
    const before = (await ourContacts()).length;
    const res = await postContact(tech, { scanId, cardImageUrl: `/api/scans/${scanId}/image` });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("scan_already_saved");
    expect(typeof body.message).toBe("string");
    expect(body.contact.id).toBe(firstId);
    expect(body.contact.cardImageUrl).toBe(`/api/scans/${scanId}/image`);
    expect((await ourContacts()).length).toBe(before);
    expect(await scanContact(scanId)).toBe(firstId);
  });

  it("an explicit create_separate does not get around it", async () => {
    const before = (await ourContacts()).length;
    const res = await postContact(tech, { scanId, dedupeResolution: "create_separate" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("scan_already_saved");
    expect((await ourContacts()).length).toBe(before);
    expect(await scanContact(scanId)).toBe(firstId);
  });

  it("add_interaction to ANOTHER contact does not move the scan", async () => {
    const other = await postContact(tech, { dedupeResolution: "create_separate" });
    expect(other.status).toBe(201);
    const otherId = (await other.json()).id;
    const res = await postContact(tech, { scanId, dedupeResolution: "add_interaction", matchedContactId: otherId });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("scan_already_saved");
    expect(body.contact.id).toBe(firstId);
    expect(await scanContact(scanId)).toBe(firstId);
  });

  it("add_interaction to the SAME contact is allowed and changes nothing (idempotent)", async () => {
    const before = (await ourContacts()).length;
    const res = await postContact(tech, { scanId, dedupeResolution: "add_interaction", matchedContactId: firstId });
    expect(res.status).toBe(201);
    expect((await res.json()).id).toBe(firstId);
    expect((await ourContacts()).length).toBe(before);
    expect(await scanContact(scanId)).toBe(firstId);
  });

  it("the contact in the 409 answer is returned under the card-image rule", async () => {
    const hostileScan = await makeScan(tech.companyId);
    const [row] = await db
      .insert(contactsTable)
      .values({ companyId: tech.companyId, firstName: "Link", lastName: `${MARK}hostile`, fullName: `Link ${MARK}hostile`, tags: "[]", status: "new", cardImageUrl: "@attacker.example/x.jpg" })
      .returning();
    await db.update(scansTable).set({ contactId: row.id }).where(eq(scansTable.id, hostileScan));
    const res = await postContact(tech, { scanId: hostileScan });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("scan_already_saved");
    expect(body.contact.id).toBe(row.id);
    expect(body.contact.cardImageUrl ?? null).toBeNull();
  });

  it("a scan whose contact is no longer live may be saved again", async () => {
    const orphan = await makeScan(tech.companyId);
    const [gone] = await db
      .insert(contactsTable)
      .values({ companyId: tech.companyId, firstName: "Link", lastName: `${MARK}gone`, fullName: `Link ${MARK}gone`, tags: "[]", status: "new", deletedAt: new Date() })
      .returning();
    await db.update(scansTable).set({ contactId: gone.id }).where(eq(scansTable.id, orphan));
    const res = await postContact(tech, { scanId: orphan, cardImageUrl: `/api/scans/${orphan}/image`, dedupeResolution: "create_separate" });
    expect(res.status).toBe(201);
    expect(await scanContact(orphan)).toBe((await res.json()).id);
  });

  it("another tenant's saved scan is refused as before (400 Invalid cardImageUrl / Invalid scanId) — never answered with that tenant's contact", async () => {
    const withImage = await postContact(nexus, { scanId, cardImageUrl: `/api/scans/${scanId}/image` });
    expect(withImage.status).toBe(400);
    const a = await withImage.json();
    expect(a.error).toBe("Invalid cardImageUrl");
    expect(a.contact).toBeUndefined();
    const scanOnly = await postContact(nexus, { scanId });
    expect(scanOnly.status).toBe(400);
    const b = await scanOnly.json();
    expect(b.error).toBe("Invalid scanId");
    expect(b.contact).toBeUndefined();
    expect(await scanContact(scanId)).toBe(firstId);
  });
});

describe("POST /contacts — two saves of the same card at the same instant", () => {
  it("exactly one contact: one 201 and one 409 scan_already_saved naming it (the scan row is locked inside the create transaction)", async () => {
    const scanId = await makeScan(tech.companyId);
    const [admin] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, TECHCORP.email));
    const user = await loadAuthUserById(admin.id);
    expect(user).not.toBeNull();

    // Barrier: both saves pass every check made BEFORE the create transaction
    // (the scan has no contact yet for either), and only then may either open it.
    const original = db.transaction.bind(db);
    let arrived = 0;
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => (release = resolve));
    (db as any).transaction = async (fn: any, cfg?: any) => {
      arrived += 1;
      if (arrived === 2) release();
      await bothArrived;
      return original(fn, cfg);
    };
    let results: Awaited<ReturnType<typeof createContact>>[];
    try {
      const save = (n: number) =>
        createContact(user!, {
          firstName: "Race",
          lastName: `${MARK}race${n}`,
          email: `race-${uniq}-${n}@x.example`,
          scanId,
          cardImageUrl: `/api/scans/${scanId}/image`,
          dedupeResolution: "create_separate",
        });
      results = await Promise.all([save(1), save(2)]);
    } finally {
      (db as any).transaction = original;
    }
    expect(arrived).toBeGreaterThanOrEqual(2);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const created = results.find((r) => r.status === 201)!.body as { id: number };
    const refused = results.find((r) => r.status === 409)!.body as { code: string; contact: { id: number } };
    expect(refused.code).toBe("scan_already_saved");
    expect(refused.contact.id).toBe(created.id);

    const raced = await db.select({ id: contactsTable.id }).from(contactsTable).where(like(contactsTable.lastName, `${MARK}race%`));
    expect(raced.map((c) => c.id)).toEqual([created.id]);
    expect(await scanContact(scanId)).toBe(created.id);
  });
});
