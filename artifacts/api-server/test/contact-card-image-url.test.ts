import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db, contactsTable, scansTable } from "@workspace/db";
import { MAX_CARD_IMAGE_URL_CHARS, parseCardImageUrl } from "../src/lib/card-image-ref.js";

// contacts.cardImageUrl may only name the tenant's own scan image
// (`/api/scans/<id>/image`) or carry an inline `data:image/(png|jpeg|webp);base64,…`
// image. The mobile app requests that value WITH the session token, so a value
// that points anywhere else must never be stored (POST /contacts, POST
// /contacts/merge field choice and backfill). Existing rows are not rewritten.
// Runs against the LIVE API at localhost:80 with the seeded test tenants.

const BASE = "http://localhost:80/api";
const TECHCORP = { email: "admin@techcorp.com", password: "Admin123!" };
const NEXUS = { email: "admin@nexussys.io", password: "Admin123!" };

type Session = { token: string; companyId: number };

async function login(creds: { email: string; password: string }): Promise<Session> {
  const res = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(creds),
  });
  if (!res.ok) throw new Error(`login failed for ${creds.email}: ${res.status}`);
  const body = await res.json();
  return { token: body.token, companyId: body.user.companyId };
}

function authHeaders(s: Session) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${s.token}` };
}

const createdContactIds: number[] = [];
const createdScanIds: number[] = [];
const uniq = Date.now().toString(36);
let seq = 0;

async function postContact(s: Session, cardImageUrl: unknown): Promise<Response> {
  seq += 1;
  const res = await fetch(`${BASE}/contacts`, {
    method: "POST",
    headers: authHeaders(s),
    body: JSON.stringify({
      firstName: "CardImage",
      lastName: `T${uniq}${seq}`,
      email: `card-image-${uniq}-${seq}@x.example`,
      cardImageUrl,
      dedupeResolution: "create_separate",
    }),
  });
  if (res.status === 201) {
    const body = await res.clone().json();
    if (body?.id) createdContactIds.push(body.id);
  }
  return res;
}

async function makeScan(companyId: number): Promise<number> {
  const [scan] = await db.insert(scansTable).values({ companyId, status: "completed" }).returning();
  createdScanIds.push(scan.id);
  return scan.id;
}

async function makeContactRow(companyId: number, overrides: Partial<typeof contactsTable.$inferInsert> = {}) {
  const [c] = await db
    .insert(contactsTable)
    .values({ companyId, firstName: "Merge", lastName: `M${uniq}`, fullName: `Merge M${uniq}`, tags: JSON.stringify([]), status: "new", ...overrides })
    .returning();
  createdContactIds.push(c.id);
  return c;
}

let tech: Session;
let nexus: Session;
let techScan: number;
let nexusScan: number;

beforeAll(async () => {
  const health = await fetch(`${BASE}/healthz`);
  expect(health.ok, `API not healthy at ${BASE}/healthz`).toBe(true);
  tech = await login(TECHCORP);
  nexus = await login(NEXUS);
  expect(tech.companyId).not.toBe(nexus.companyId);
  techScan = await makeScan(tech.companyId);
  nexusScan = await makeScan(nexus.companyId);
});

afterAll(async () => {
  if (createdScanIds.length) await db.delete(scansTable).where(inArray(scansTable.id, createdScanIds));
  if (createdContactIds.length) await db.delete(contactsTable).where(inArray(contactsTable.id, createdContactIds));
});

const PNG_1PX =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("POST /contacts — accepted card image forms", () => {
  it("stores the relative path of the tenant's own scan image exactly", async () => {
    const res = await postContact(tech, `/api/scans/${techScan}/image`);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.cardImageUrl).toBe(`/api/scans/${techScan}/image`);
  });

  it("stores the inline png / jpeg / webp data URL the web Scan page sends", async () => {
    for (const mime of ["png", "jpeg", "webp"]) {
      const value = PNG_1PX.replace("image/png", `image/${mime}`);
      const res = await postContact(tech, value);
      expect(res.status, mime).toBe(201);
      expect((await res.json()).cardImageUrl).toBe(value);
    }
  });

  it("null / absent stays null", async () => {
    const res = await postContact(tech, null);
    expect(res.status).toBe(201);
    expect((await res.json()).cardImageUrl ?? null).toBeNull();
  });
});

describe("POST /contacts — every other value is refused with the 400 validation shape and nothing is stored", () => {
  const refused = [
    "@attacker.example/x.jpg",
    ".attacker.example/api/scans/1/image",
    ":443@attacker.example/x",
    "//attacker.example/api/scans/1/image",
    "https://attacker.example/api/scans/1/image",
    "http://localhost/api/scans/1/image",
    "https://admin.kaptnow.com/api/scans/1/image",
    "/api/scans/1/image?x=1",
    "/api/scans/1/image#frag",
    "/api/scans/1/image/",
    "/api/scans/../users/1/image",
    "/api/scans/%31/image",
    "/api/scans/1%2fimage",
    "/api/scans/1/image\\",
    "\\\\attacker.example\\x",
    "/api/scans/0/image",
    "/api/scans/01/image",
    "/API/scans/1/image",
    " /api/scans/1/image",
    "/api/scans/1/image\n",
    "/api/files/0f8fad5b-d9cb-469f-a165-70867728950e",
    "javascript:alert(1)",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
    "data:text/html;base64,PGgxPng8L2gxPg==",
    "data:image/png,not-base64",
    "data:image/png;base64,abc def",
    "",
  ];

  for (const value of refused) {
    it(`refuses ${JSON.stringify(value)}`, async () => {
      const before = createdContactIds.length;
      const res = await postContact(tech, value);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe("Validation failed");
      expect(Array.isArray(body.details)).toBe(true);
      expect(body.details.map((d: { field: string }) => d.field)).toContain("cardImageUrl");
      expect(createdContactIds.length).toBe(before);
    });
  }

  it("refuses a non-string value", async () => {
    const res = await postContact(tech, { url: `/api/scans/${techScan}/image` });
    expect(res.status).toBe(400);
  });

  it("refuses an inline image above the scan-image size limit", async () => {
    const prefix = "data:image/jpeg;base64,";
    const oversize = prefix + "A".repeat(MAX_CARD_IMAGE_URL_CHARS - prefix.length + 4);
    const res = await postContact(tech, oversize);
    expect(res.status).toBe(400);
  });
});

describe("POST /contacts — the scan must belong to the contact's own tenant", () => {
  it("refuses another tenant's scan (400 Invalid cardImageUrl) and stores nothing", async () => {
    const before = createdContactIds.length;
    const res = await postContact(tech, `/api/scans/${nexusScan}/image`);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid cardImageUrl");
    expect(createdContactIds.length).toBe(before);
  });

  it("refuses a scan that does not exist", async () => {
    const res = await postContact(tech, "/api/scans/2147483000/image");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid cardImageUrl");
  });

  it("refuses a soft-deleted scan", async () => {
    const id = await makeScan(tech.companyId);
    await db.update(scansTable).set({ deletedAt: new Date() }).where(eq(scansTable.id, id));
    const res = await postContact(tech, `/api/scans/${id}/image`);
    expect(res.status).toBe(400);
  });

  it("the other tenant may name its own scan", async () => {
    const res = await postContact(nexus, `/api/scans/${nexusScan}/image`);
    expect(res.status).toBe(201);
  });
});

describe("POST /contacts/merge — the card image of the surviving contact follows the same rule", () => {
  async function merge(s: Session, body: Record<string, unknown>) {
    return fetch(`${BASE}/contacts/merge`, { method: "POST", headers: authHeaders(s), body: JSON.stringify(body) });
  }

  it("refuses an explicit field choice that names another host or another tenant's scan, and changes nothing", async () => {
    for (const value of ["@attacker.example/x.jpg", "https://attacker.example/i.png", `/api/scans/${nexusScan}/image`]) {
      const primary = await makeContactRow(tech.companyId, { email: `m-p-${uniq}-${++seq}@x.example` });
      const dup = await makeContactRow(tech.companyId, { email: `m-d-${uniq}-${++seq}@x.example` });
      const res = await merge(tech, { primaryId: primary.id, duplicateIds: [dup.id], fieldValues: { cardImageUrl: value } });
      expect(res.status, value).toBe(400);
      expect((await res.json()).error).toBe("Invalid cardImageUrl");
      const [p] = await db.select().from(contactsTable).where(eq(contactsTable.id, primary.id));
      expect(p.cardImageUrl).toBeNull();
      const [d] = await db.select().from(contactsTable).where(eq(contactsTable.id, dup.id));
      expect(d).toBeDefined();
    }
  });

  it("accepts an explicit choice of the tenant's own scan image", async () => {
    const primary = await makeContactRow(tech.companyId, { email: `m-p-${uniq}-${++seq}@x.example` });
    const dup = await makeContactRow(tech.companyId, { email: `m-d-${uniq}-${++seq}@x.example` });
    const res = await merge(tech, { primaryId: primary.id, duplicateIds: [dup.id], fieldValues: { cardImageUrl: `/api/scans/${techScan}/image` } });
    expect(res.status).toBe(200);
    expect((await res.json()).cardImageUrl).toBe(`/api/scans/${techScan}/image`);
  });

  it("does not carry a stored value of another shape onto the primary, but carries an accepted one", async () => {
    // Rows written directly (as older data may be): the backfill must not spread the bad value.
    const primary = await makeContactRow(tech.companyId, { email: `m-p-${uniq}-${++seq}@x.example` });
    const bad = await makeContactRow(tech.companyId, { email: `m-d-${uniq}-${++seq}@x.example`, cardImageUrl: "@attacker.example/x.jpg" });
    const res = await merge(tech, { primaryId: primary.id, duplicateIds: [bad.id] });
    expect(res.status).toBe(200);
    expect((await res.json()).cardImageUrl ?? null).toBeNull();

    const primary2 = await makeContactRow(tech.companyId, { email: `m-p-${uniq}-${++seq}@x.example` });
    const good = await makeContactRow(tech.companyId, { email: `m-d-${uniq}-${++seq}@x.example`, cardImageUrl: `/api/scans/${techScan}/image` });
    const res2 = await merge(tech, { primaryId: primary2.id, duplicateIds: [good.id] });
    expect(res2.status).toBe(200);
    expect((await res2.json()).cardImageUrl).toBe(`/api/scans/${techScan}/image`);
  });
});

describe("authenticated image and file routes answer directly — never with a redirect a token could follow", () => {
  it("GET /scans/:id/image, GET /files/:id and PUT /files/uploads/:id answer without a 3xx or a Location", async () => {
    const requests: Array<[string, RequestInit]> = [
      [`/scans/${techScan}/image`, { method: "GET" }],
      ["/files/0f8fad5b-d9cb-469f-a165-70867728950e", { method: "GET" }],
      ["/files/uploads/0f8fad5b-d9cb-469f-a165-70867728950e", { method: "PUT", body: "x", headers: { "Content-Type": "application/octet-stream" } }],
    ];
    for (const [path, init] of requests) {
      const res = await fetch(`${BASE}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${tech.token}` },
        redirect: "manual",
      });
      const isRedirect = res.status >= 300 && res.status < 400;
      expect(isRedirect, `${path} answered ${res.status}`).toBe(false);
      expect(res.headers.get("location"), path).toBeNull();
      await res.arrayBuffer();
    }
  });
});

describe("parseCardImageUrl (the rule itself)", () => {
  it("matches the OpenAPI pattern's decisions on representative values", () => {
    expect(parseCardImageUrl(null)).toBeNull();
    expect(parseCardImageUrl(undefined)).toBeNull();
    expect(parseCardImageUrl("/api/scans/12/image")).toEqual({ kind: "scan", scanId: 12 });
    expect(parseCardImageUrl(PNG_1PX)).toEqual({ kind: "data" });
    expect(parseCardImageUrl("/api/scans/2147483648/image")).toBe("invalid");
    expect(parseCardImageUrl("@attacker.example/x")).toBe("invalid");
    expect(parseCardImageUrl(42)).toBe("invalid");
  });
});
