import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import sharp from "sharp";
import {
  db,
  companiesTable,
  contactsTable,
  scansTable,
  aiSettingsTable,
  aiInvocationsTable,
  aiUsageReservationsTable,
  aiCopilotOutputsTable,
  aiInsightsTable,
  aiWorkflowRecommendationsTable,
  auditLogsTable,
  notificationsTable,
  platformSettingsTable,
  storageObjectsTable,
  subscriptionUsageReservationsTable,
  userCompanyAccessTable,
} from "@workspace/db";

// Restricted acceptance mode — AI only for the companies on the Platform Owner's allow-list.
//
// End to end against the LIVE local API on the deterministic test engine: outside
// production a provider may be given a test model ("stub-…"), answered by the stub engine
// under that provider's name, so no provider is ever contacted and no key exists here.
// The restriction is its own platform setting ("ai_acceptance_restriction", saved through
// PUT /platform/ai/acceptance-restriction) next to the provider policy ("ai_providers").
// Both are global state: every change goes through the API, and afterAll puts back what
// this file found — unrestricted and on the shipped models if what it found was the
// leftover of an interrupted run (test models, or a restriction), so one broken run can
// never shut AI off for the suites that follow.
const BASE = "http://localhost:80/api";
const PLATFORM = { email: "admin@cardscannerpro.com", password: "Admin123!" };
const PW = "Admin123!";
const SUFFIX = Date.now();
const NOT_AUTHORIZED = "AI_TENANT_NOT_AUTHORIZED";
const NOT_AUTHORIZED_MESSAGE = "AI is not enabled for your organization yet.";

type Provider = "anthropic" | "gemini";
interface Policy {
  primary: Provider;
  fallbackEnabled: boolean;
  alertThresholdPct: number;
  providers: Record<Provider, { enabled: boolean; model: string; monthlyLimitMicroUsd: number | null }>;
  tenantOverrides: Array<{ companyId: number; provider: Provider; model: string | null }>;
}
interface Restriction {
  acceptanceRestricted: boolean;
  allowedCompanyIds: number[];
}
interface Tenant {
  companyId: number;
  token: string;
  userId: number;
  contactId: number;
}

let platformToken = "";
let originalPolicy: Policy | null = null;
let originalRestriction: Restriction | null = null;
const companyIds: number[] = [];
let imageSeq = 0;

function headers(token?: string) {
  return { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}
async function api(method: string, path: string, token?: string, body?: unknown) {
  return fetch(`${BASE}${path}`, { method, headers: headers(token), body: body === undefined ? undefined : JSON.stringify(body) });
}
async function login(creds: { email: string; password: string }) {
  const res = await api("POST", "/auth/login", undefined, creds);
  if (!res.ok) throw new Error(`login failed for ${creds.email}: ${res.status}`);
  return (await res.json()) as { token: string; user: { id: number } };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate: () => Promise<boolean>, label: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await sleep(150);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

// ── The platform settings ────────────────────────────────────────────────────────────────

async function status() {
  const res = await api("GET", "/platform/ai/providers", platformToken);
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}
function plain(s: any): Policy {
  return {
    primary: s.policy.primary,
    fallbackEnabled: s.policy.fallbackEnabled,
    alertThresholdPct: s.policy.alertThresholdPct,
    providers: { anthropic: { ...s.policy.providers.anthropic }, gemini: { ...s.policy.providers.gemini } },
    tenantOverrides: s.policy.tenantOverrides.map((o: any) => ({ companyId: o.companyId, provider: o.provider, model: o.model })),
  };
}
const restrictionOf = (s: any): Restriction => ({ acceptanceRestricted: s.policy.acceptanceRestricted, allowedCompanyIds: s.policy.allowedCompanies.map((c: any) => c.companyId) });
async function putPolicy(policy: unknown, expectedVersion: number, confirm?: boolean) {
  return api("PUT", "/platform/ai/providers", platformToken, { policy, expectedVersion, ...(confirm === undefined ? {} : { confirm }) });
}
async function putRestriction(r: Record<string, unknown>, expectedVersion: number, confirm?: boolean, token = platformToken) {
  return api("PUT", "/platform/ai/acceptance-restriction", token, { ...r, expectedVersion, ...(confirm === undefined ? {} : { confirm }) });
}
async function setPolicy(policy: Policy) {
  const current = await status();
  const res = await putPolicy(policy, current.version, true);
  expect(res.status, `set policy: ${await res.clone().text()}`).toBe(200);
  return (await res.json()) as any;
}
async function setRestriction(restricted: boolean, allowedIds: number[]) {
  const current = await status();
  const res = await putRestriction({ acceptanceRestricted: restricted, allowedCompanyIds: allowedIds }, current.restriction.version, true);
  expect(res.status, `set restriction: ${await res.clone().text()}`).toBe(200);
  return (await res.json()) as any;
}
/** Both providers on test models (each "has credentials"), Claude primary, fallback on. */
function sim(over: { claude?: string; gemini?: string; fallback?: boolean } = {}): Policy {
  return {
    primary: "anthropic",
    fallbackEnabled: over.fallback ?? true,
    alertThresholdPct: 80,
    providers: {
      anthropic: { enabled: true, model: over.claude ?? "stub-model", monthlyLimitMicroUsd: null },
      gemini: { enabled: true, model: over.gemini ?? "stub-model", monthlyLimitMicroUsd: null },
    },
    tenantOverrides: [],
  };
}
const SHIPPED: Policy = {
  primary: "anthropic",
  fallbackEnabled: true,
  alertThresholdPct: 80,
  providers: { anthropic: { enabled: true, model: "claude-opus-5-5", monthlyLimitMicroUsd: null }, gemini: { enabled: true, model: "gemini-2.5-flash", monthlyLimitMicroUsd: null } },
  tenantOverrides: [],
};
const hasTestModels = (p: Policy) => [p.providers.anthropic.model, p.providers.gemini.model, ...p.tenantOverrides.map((o) => o.model ?? "")].some((m) => m.startsWith("stub-"));

// ── Tenants and requests ─────────────────────────────────────────────────────────────────

async function makeTenant(label: string): Promise<Tenant> {
  const created = await api("POST", "/companies", platformToken, { name: `QA AIAllow ${label} ${SUFFIX}`, plan: "professional" });
  expect(created.status).toBe(201);
  const companyId = (await created.json()).id as number;
  companyIds.push(companyId);
  await db.update(companiesTable).set({ status: "active" }).where(eq(companiesTable.id, companyId));
  const auth = await makeAdmin(label, companyId);
  const contact = await api("POST", "/contacts", auth.token, { firstName: "Probe", lastName: label, email: `probe-${label.toLowerCase()}-${SUFFIX}@example.test`, company: "Acme Trading" });
  expect(contact.status, await contact.clone().text()).toBe(201);
  await settled(companyId);
  return { companyId, token: auth.token, userId: auth.user.id, contactId: (await contact.json()).id };
}
async function makeAdmin(label: string, companyId: number) {
  const email = `qa-${label.toLowerCase()}@aiallow-${label.toLowerCase()}-${SUFFIX}.test`;
  const user = await api("POST", "/users", platformToken, { email, name: `QA ${label}`, role: "primary_admin", password: PW, companyId });
  expect(user.status).toBe(201);
  return login({ email, password: PW });
}

/** Resolves once the company's ledger has stopped growing. */
async function settled(companyId: number): Promise<void> {
  let last = -1;
  for (let i = 0; i < 20; i++) {
    await sleep(200);
    const now = (await ledgerSince(companyId, 0)).length;
    if (now === last) return;
    last = now;
  }
}

async function freshImage(): Promise<string> {
  imageSeq += 1;
  const jpeg = await sharp({ create: { width: 96, height: 64, channels: 3, background: { r: (imageSeq * 53) % 256, g: (imageSeq * 29) % 256, b: (SUFFIX + imageSeq * 7) % 256 } } })
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}

async function lastLedgerId(): Promise<number> {
  const [row] = await db.select({ id: aiInvocationsTable.id }).from(aiInvocationsTable).orderBy(desc(aiInvocationsTable.id)).limit(1);
  return row?.id ?? 0;
}
async function ledgerSince(companyId: number, afterId: number) {
  return db.select().from(aiInvocationsTable).where(and(eq(aiInvocationsTable.companyId, companyId), gt(aiInvocationsTable.id, afterId))).orderBy(aiInvocationsTable.id);
}
async function allLedgerSince(afterId: number) {
  return db.select().from(aiInvocationsTable).where(gt(aiInvocationsTable.id, afterId)).orderBy(aiInvocationsTable.id);
}
async function reservationsOf(companyId: number) {
  return db.select().from(aiUsageReservationsTable).where(eq(aiUsageReservationsTable.companyId, companyId));
}
/** Everything a capture can leave behind for a company: scan rows, scan-capacity reservations, stored objects. */
async function captureFootprint(companyId: number) {
  const [scans] = await db.select({ n: sql<number>`count(*)::int` }).from(scansTable).where(eq(scansTable.companyId, companyId));
  const [reservations] = await db.select({ n: sql<number>`count(*)::int` }).from(subscriptionUsageReservationsTable).where(eq(subscriptionUsageReservationsTable.companyId, companyId));
  const [objects] = await db.select({ n: sql<number>`count(*)::int` }).from(storageObjectsTable).where(eq(storageObjectsTable.companyId, companyId));
  return { scans: scans.n, reservations: reservations.n, objects: objects.n };
}
const brief = (rows: Array<{ provider: string; model: string; status: string; requestId: string }>) =>
  rows.map((r) => `${r.provider}/${r.model}/${r.status}${r.requestId.endsWith("-fb1") ? "/fb" : ""}`);

async function scan(t: { token: string }) {
  const res = await api("POST", "/scans", t.token, { imageData: await freshImage(), appLanguage: "en" });
  return { status: res.status, body: (await res.json()) as any };
}
async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await api(method, path, token, body);
  return { status: res.status, body: (await res.json()) as any };
}
function expectRefused(res: { status: number; body: any }, label: string) {
  expect(res.status, `${label}: ${JSON.stringify(res.body)}`).toBe(403);
  expect(res.body.code, label).toBe(NOT_AUTHORIZED);
  expect(String(res.body.error).startsWith(NOT_AUTHORIZED_MESSAGE), label).toBe(true);
  // Nothing about the list, another company, a provider or a model.
  expect(JSON.stringify(res.body), label).not.toMatch(/anthropic|gemini|claude|stub-|QA AIAllow|allow-list|allowed/i);
}

let allowed: Tenant;
let other: Tenant;
let otherScanId = 0;
let dual: { token: string; userId: number };

beforeAll(async () => {
  const health = await fetch(`${BASE}/healthz`);
  if (!health.ok) throw new Error(`API health check failed: ${health.status}`);
  platformToken = (await login(PLATFORM)).token;
  const found = await status();
  originalPolicy = hasTestModels(plain(found)) ? SHIPPED : plain(found);
  originalRestriction = found.policy.acceptanceRestricted ? { acceptanceRestricted: false, allowedCompanyIds: [] } : restrictionOf(found);
  // Start unrestricted so both tenants are created the way every tenant is today.
  await setPolicy(sim());
  if (found.policy.acceptanceRestricted || found.restriction.damaged) await setRestriction(false, []);
  allowed = await makeTenant("Allowed");
  other = await makeTenant("Other");
  // A card of the other company, read while it could still use AI, with its image stored.
  const read = await scan(other);
  expect([200, 201], JSON.stringify(read.body)).toContain(read.status);
  otherScanId = read.body.id;
  await waitFor(async () => (await db.select().from(scansTable).where(eq(scansTable.id, otherScanId)))[0]?.imageUrl != null, "the card image to be stored");
  // A user whose HOME company is the listed one and who also has access to the other
  // company (user_company_access — no API writes it; a database row stands in).
  const d = await makeAdmin("Dual", allowed.companyId);
  await db.insert(userCompanyAccessTable).values({ userId: d.user.id, companyId: other.companyId });
  dual = { token: d.token, userId: d.user.id };
  await settled(other.companyId);
});

afterAll(async () => {
  if (platformToken) {
    const current = await status();
    if (originalPolicy) {
      const res = await putPolicy(originalPolicy, current.version, true);
      if (res.status !== 200) throw new Error(`could not restore the AI provider policy: ${res.status} ${await res.text()}`);
    }
    if (originalRestriction) {
      const now = await status();
      const res = await putRestriction({ ...originalRestriction }, now.restriction.version, true);
      if (res.status !== 200) throw new Error(`could not restore the AI acceptance restriction: ${res.status} ${await res.text()}`);
    }
  }
  await db.delete(notificationsTable).where(sql`${notificationsTable.metadata} ->> 'kind' in ('ai_platform_spend','ai_provider_problem')`);
  if (dual) await db.delete(userCompanyAccessTable).where(eq(userCompanyAccessTable.userId, dual.userId));
  for (const cid of companyIds) {
    await db.delete(aiInvocationsTable).where(eq(aiInvocationsTable.companyId, cid));
    await db.delete(aiUsageReservationsTable).where(eq(aiUsageReservationsTable.companyId, cid));
    await db.delete(aiSettingsTable).where(eq(aiSettingsTable.companyId, cid));
    await db.delete(scansTable).where(eq(scansTable.companyId, cid));
  }
});

// ═════════════════════════════════════════════════════════════════════════════════════════

describe("A — the restriction is the Platform Owner's: its own document, confirmed, versioned and audited", () => {
  it("only the Platform Owner reads or changes it: anonymous 401, tenant primary admins 403 — nothing changes", async () => {
    const before = await status();
    const body = { acceptanceRestricted: true, allowedCompanyIds: [allowed.companyId] };
    expect((await api("GET", "/platform/ai/providers")).status).toBe(401);
    expect((await api("PUT", "/platform/ai/acceptance-restriction", undefined, { ...body, expectedVersion: before.restriction.version, confirm: true })).status).toBe(401);
    for (const t of [allowed, other]) {
      expect((await api("GET", "/platform/ai/providers", t.token)).status).toBe(403);
      expect((await putRestriction({ acceptanceRestricted: false, allowedCompanyIds: [t.companyId] }, before.restriction.version, true, t.token)).status).toBe(403);
    }
    const after = await status();
    expect(after.restriction.version).toBe(before.restriction.version);
    expect(after.policy.acceptanceRestricted).toBe(false);
  });

  it("turning it on is held back until confirmed, then stored under its own key with exactly one audit row — the provider policy untouched", async () => {
    const before = await status();
    const wanted = { acceptanceRestricted: true, allowedCompanyIds: [allowed.companyId] };
    const held = await putRestriction(wanted, before.restriction.version);
    expect(held.status).toBe(409);
    const body = await held.json();
    expect(body.code).toBe("AI_POLICY_CONFIRMATION_REQUIRED");
    expect(body.context.warnings.join(" ")).toMatch(/Restricted acceptance mode will be on: AI serves only the 1 company on the allow-list/);
    expect((await status()).restriction.version).toBe(before.restriction.version);

    const auditsBefore = await db.select({ id: auditLogsTable.id }).from(auditLogsTable).where(eq(auditLogsTable.action, "platform.ai_acceptance_restriction.update"));
    const saved = await putRestriction(wanted, before.restriction.version, true);
    expect(saved.status, await saved.clone().text()).toBe(200);
    const s = await saved.json();
    expect(s.restriction).toMatchObject({ version: before.restriction.version + 1, persisted: true, damaged: false });
    expect(s.version).toBe(before.version); // the provider policy did not move
    expect(s.policy.acceptanceRestricted).toBe(true);
    expect(s.policy.allowedCompanies).toEqual([{ companyId: allowed.companyId, companyName: `QA AIAllow Allowed ${SUFFIX}` }]);
    expect(s.effective.notes.join(" ")).toMatch(/Restricted acceptance mode is on/);

    const [row] = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, "ai_acceptance_restriction"));
    expect(row.value).toEqual(wanted);
    const [policyRow] = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, "ai_providers"));
    expect(Object.keys(policyRow.value as object)).not.toContain("acceptanceRestricted");

    const audits = await db.select().from(auditLogsTable).where(eq(auditLogsTable.action, "platform.ai_acceptance_restriction.update")).orderBy(desc(auditLogsTable.id));
    expect(audits.length).toBe(auditsBefore.length + 1);
    const meta = audits[0].metadata as any;
    expect([audits[0].companyId, audits[0].entityId]).toEqual([null, "ai_acceptance_restriction"]);
    expect(meta.changed).toEqual(["acceptanceRestricted", "allowedCompanyIds"]);
    expect(meta.confirmed).toBe(true);
    expect(meta.before.acceptanceRestricted).toBe(false);
    expect(meta.after).toEqual(wanted);
    expect(meta.version).toBe(s.restriction.version);
  });

  it("a stale version is refused (409) and changes nothing", async () => {
    const current = await status();
    const res = await putRestriction({ acceptanceRestricted: false, allowedCompanyIds: [] }, current.restriction.version - 1, true);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("AI_POLICY_VERSION_CONFLICT");
    const after = await status();
    expect(after.restriction.version).toBe(current.restriction.version);
    expect(after.policy.acceptanceRestricted).toBe(true);
  });

  it("refuses a company that does not exist, a duplicate, a wrong type and an oversized list — and stores nothing", async () => {
    const before = await status();
    const v = before.restriction.version;
    const ghost = await putRestriction({ acceptanceRestricted: true, allowedCompanyIds: [allowed.companyId, 2_000_000_000] }, v, true);
    expect(ghost.status).toBe(400);
    const ghostBody = await ghost.json();
    expect(ghostBody.code).toBe("AI_POLICY_INVALID");
    expect(ghostBody.context.issues[0]).toMatchObject({ field: "allowedCompanyIds.1", code: "POLICY_ALLOWED_COMPANY_UNKNOWN" });
    const dup = await putRestriction({ acceptanceRestricted: true, allowedCompanyIds: [allowed.companyId, allowed.companyId] }, v, true);
    expect(dup.status).toBe(400);
    expect((await dup.json()).context.issues[0].code).toBe("POLICY_ALLOWED_COMPANY_DUPLICATE");
    for (const bad of [
      { acceptanceRestricted: "yes", allowedCompanyIds: [] },
      { acceptanceRestricted: true, allowedCompanyIds: "all" },
      { acceptanceRestricted: true, allowedCompanyIds: [0] },
      { acceptanceRestricted: true },
      { acceptanceRestricted: true, allowedCompanyIds: Array.from({ length: 201 }, (_, i) => i + 1) },
    ]) {
      expect((await putRestriction(bad, v, true)).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
    const after = await status();
    expect(after.restriction.version).toBe(v);
    expect(after.policy.allowedCompanies.map((c: any) => c.companyId)).toEqual([allowed.companyId]);
  });

  it("saving the provider policy never touches the restriction, and refuses the restriction's fields", async () => {
    const before = await status();
    const legacy = sim(); // what any client of the provider policy sends — a release without the mode included
    legacy.alertThresholdPct = 85;
    const res = await putPolicy(legacy, before.version);
    expect(res.status, await res.clone().text()).toBe(200);
    const s = await res.json();
    expect(s.policy.alertThresholdPct).toBe(85);
    expect(s.policy.acceptanceRestricted).toBe(true);
    expect(s.restriction.version).toBe(before.restriction.version);
    const smuggled = await putPolicy({ ...legacy, acceptanceRestricted: false }, s.version, true);
    expect(smuggled.status).toBe(400);
    expect((await status()).policy.acceptanceRestricted).toBe(true);
  });

  it("survives a rollback round trip: an older release rewriting 'ai_providers' with its five keys leaves the restriction in force", async () => {
    // What the previous release writes on any save of the provider policy: its own five keys, a new version.
    const [policyRow] = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, "ai_providers"));
    const fiveKeys = plain({ policy: { ...(policyRow.value as any), tenantOverrides: [] } });
    await db.update(platformSettingsTable).set({ value: fiveKeys as unknown as Record<string, unknown>, version: policyRow.version + 1 }).where(eq(platformSettingsTable.key, "ai_providers"));
    const s = await status(); // reads both settings afresh
    expect(s.policy.acceptanceRestricted).toBe(true);
    expect(s.policy.allowedCompanies.map((c: any) => c.companyId)).toEqual([allowed.companyId]);
    expectRefused(await scan(other), "after the round trip");
  });

  it("a damaged stored restriction closes AI for everyone (the listed company included) until it is saved again", async () => {
    const [row] = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, "ai_acceptance_restriction"));
    await db.update(platformSettingsTable).set({ value: { acceptanceRestricted: "off" } as unknown as Record<string, unknown> }).where(eq(platformSettingsTable.key, "ai_acceptance_restriction"));
    const s = await status(); // the settings page always reads fresh
    expect(s.restriction.damaged).toBe(true);
    expect(s.policy.acceptanceRestricted).toBe(true);
    expect(s.policy.allowedCompanies).toEqual([]);
    expect(s.effective.notes.join(" ")).toMatch(/could not be read: AI is closed for every company/);
    // (The status read replaced the API's cached copy: requests see the damage at once.)
    expectRefused(await scan(allowed), "damaged, listed company");
    // Saving it again repairs it.
    const repaired = await putRestriction({ acceptanceRestricted: true, allowedCompanyIds: [allowed.companyId] }, row.version, true);
    expect(repaired.status, await repaired.clone().text()).toBe(200);
    expect((await repaired.json()).restriction.damaged).toBe(false);
  });

  it("a tenant learns only about itself: its health says whether AI is enabled for it, with no provider detail, never who else is", async () => {
    const mine = await (await api("GET", "/ai/health", other.token)).json();
    expect(mine).toMatchObject({ provider: null, model: null, configured: false, status: "not_authorized", pricingAvailable: false });
    const theirs = await (await api("GET", "/ai/health", allowed.token)).json();
    expect(theirs).toMatchObject({ provider: "anthropic", configured: true, status: "ok" });
    for (const t of [allowed, other]) {
      for (const path of ["/ai/health", "/ai/settings"]) {
        const text = await (await api("GET", path, t.token)).text();
        expect(text, path).not.toMatch(/allowedCompan|acceptanceRestricted|QA AIAllow/);
        const otherId = t === allowed ? other.companyId : allowed.companyId;
        expect(text, path).not.toContain(`"companyId":${otherId}`);
      }
    }
  });
});

describe("B — a company outside the allow-list is refused; the listed company is served", () => {
  it("card scanning: the listed company is served; the other gets 403 with the capture hint — no scan row, no capacity reservation, no stored image, no ledger row", async () => {
    const mark = await lastLedgerId();
    const served = await scan(allowed);
    expect([200, 201]).toContain(served.status);
    await waitFor(async () => (await ledgerSince(allowed.companyId, mark)).length >= 1, "the listed company's row");
    expect(brief(await ledgerSince(allowed.companyId, mark))).toEqual(["anthropic/stub-model/success"]);

    const before = await captureFootprint(other.companyId);
    const contactsBefore = await db.select({ id: contactsTable.id }).from(contactsTable).where(eq(contactsTable.companyId, other.companyId));
    const refused = await scan(other);
    expectRefused(refused, "scan");
    expect(refused.body.error).toContain("You can still add contacts manually, by QR code or by NFC.");
    await sleep(500);
    expect(await captureFootprint(other.companyId)).toEqual(before);
    expect(await ledgerSince(other.companyId, mark)).toEqual([]);
    expect(await reservationsOf(other.companyId)).toEqual([]);
    expect((await db.select({ id: contactsTable.id }).from(contactsTable).where(eq(contactsTable.companyId, other.companyId))).length).toBe(contactsBefore.length);
  });

  it("an existing card of the other company: replace image, reprocess and re-score are refused before anything is stored or changed", async () => {
    const mark = await lastLedgerId();
    const [before] = await db.select().from(scansTable).where(eq(scansTable.id, otherScanId));
    const footprint = await captureFootprint(other.companyId);
    expectRefused(await call("POST", `/scans/${otherScanId}/replace-image`, other.token, { imageData: await freshImage(), appLanguage: "en" }), "replace image");
    expectRefused(await call("POST", `/scans/${otherScanId}/reprocess`, other.token, { appLanguage: "en" }), "reprocess");
    expectRefused(await call("POST", `/scans/${otherScanId}/score`, other.token, {}), "score");
    await sleep(500);
    const [after] = await db.select().from(scansTable).where(eq(scansTable.id, otherScanId));
    expect([after.status, after.imageUrl, after.extractedData]).toEqual([before.status, before.imageUrl, before.extractedData]);
    expect(await captureFootprint(other.companyId)).toEqual(footprint);
    expect(await ledgerSince(other.companyId, mark)).toEqual([]);
  });

  it("AI runs for the company that owns the data: a user of the listed company with access to the other company is refused on the other company's card", async () => {
    const mark = await lastLedgerId();
    expectRefused(await call("POST", `/scans/${otherScanId}/score`, dual.token, {}), "score another company's card");
    expectRefused(await call("POST", `/scans/${otherScanId}/reprocess`, dual.token, { appLanguage: "en" }), "reprocess another company's card");
    await sleep(300);
    expect(await allLedgerSince(mark)).toEqual([]);
    // Their own (listed) company is served.
    expect([200, 201]).toContain((await scan(dual)).status);
  });

  it("a capture batch with card images is refused as a whole, before any capacity is reserved or a job queued", async () => {
    const footprint = await captureFootprint(other.companyId);
    const res = await call("POST", "/scans/batch-analyze", other.token, { items: [{ key: "a", fields: {}, imageData: await freshImage() }, { key: "b", fields: {}, imageData: await freshImage() }] });
    expectRefused(res, "capture batch");
    expect(await captureFootprint(other.companyId)).toEqual(footprint);
  });

  it("enrichment and the Copilot answer 403 with the code; the contact is not written and no draft is stored", async () => {
    const mark = await lastLedgerId();
    expectRefused(await call("POST", `/contacts/${other.contactId}/enrich`, other.token, {}), "enrich");
    const [contact] = await db.select().from(contactsTable).where(eq(contactsTable.id, other.contactId));
    expect(contact.enrichedAt).toBeNull();
    expect(contact.industry ?? null).toBeNull();
    expectRefused(await call("POST", `/ai/copilot/contact/${other.contactId}/email`, other.token, { language: "en", instructions: "intro", regenerate: true }), "copilot");
    expect(await db.select().from(aiCopilotOutputsTable).where(eq(aiCopilotOutputsTable.companyId, other.companyId))).toEqual([]);
    expect(await ledgerSince(other.companyId, mark)).toEqual([]);
    expect(await reservationsOf(other.companyId)).toEqual([]);
  });

  it("insights, workflow, executive and the Assistant keep their deterministic answers (200) — nothing AI-sourced, no ledger row", async () => {
    const mark = await lastLedgerId();
    const insights = await call("POST", `/ai/insights/contact/${other.contactId}/analyze`, other.token, {});
    expect(insights.status).toBe(200);
    expect(insights.body.aiErrors.length).toBeGreaterThan(0);
    expect(insights.body.aiErrors.every((e: any) => e.message === NOT_AUTHORIZED_MESSAGE)).toBe(true);
    const insightRows = await db.select().from(aiInsightsTable).where(eq(aiInsightsTable.companyId, other.companyId));
    expect(insightRows.length).toBeGreaterThan(0);
    expect(insightRows.every((r) => r.source === "deterministic")).toBe(true);

    const lead = await call("POST", "/leads", other.token, { contactId: other.contactId, stage: "prospect", title: "Allow-list sweep" });
    expect(lead.status).toBe(201);
    const wf = await call("POST", `/ai/workflow/lead/${lead.body.id}/analyze`, other.token, {});
    expect(wf.status).toBe(200);
    const recs = wf.body.recommendations as Array<{ source: string; provider: string | null }>;
    expect(recs.length).toBeGreaterThan(0);
    expect(recs.every((r) => r.source === "deterministic" && r.provider == null)).toBe(true);
    const wfRows = await db.select().from(aiWorkflowRecommendationsTable).where(eq(aiWorkflowRecommendationsTable.companyId, other.companyId));
    expect(wfRows.every((r) => r.source === "deterministic")).toBe(true);

    const exec = await call("POST", "/ai/executive/summaries", other.token, { period: "week" });
    expect([200, 201]).toContain(exec.status);
    expect(exec.body.source).toBe("deterministic");

    const conv = await call("POST", "/ai/assistant/conversations", other.token, {});
    const msg = await call("POST", `/ai/assistant/conversations/${conv.body.id}/messages`, other.token, { content: "Where are the bottlenecks in our pipeline?" });
    expect([200, 201]).toContain(msg.status);
    expect(msg.body.assistantMessage.source).toBe("deterministic");
    expect(msg.body.assistantMessage.provider ?? null).toBeNull();

    await sleep(300);
    expect(await ledgerSince(other.companyId, mark)).toEqual([]);
  });

  it("background lead scoring on contact creation: skipped for the other company (no ledger row, no score, nothing retried); scored for the listed one", async () => {
    const mark = await lastLedgerId();
    const mk = async (t: Tenant, n: string) => {
      const res = await api("POST", "/contacts", t.token, { firstName: "Scored", lastName: n, email: `scored-${n}-${SUFFIX}@example.test`, company: "Acme Trading" });
      expect(res.status, await res.clone().text()).toBe(201);
      return (await res.json()).id as number;
    };
    const listedId = await mk(allowed, "listed");
    const otherId = await mk(other, "other");
    await waitFor(async () => (await ledgerSince(allowed.companyId, mark)).some((r) => r.feature === "lead_scoring"), "the listed company's scoring row");
    await waitFor(async () => (await db.select().from(contactsTable).where(eq(contactsTable.id, listedId)))[0].leadScore != null, "the listed company's score");
    await sleep(1500);
    expect(await ledgerSince(other.companyId, mark)).toEqual([]);
    const [c] = await db.select().from(contactsTable).where(eq(contactsTable.id, otherId));
    expect([c.leadScore, c.leadTemperature, c.aiReasoning]).toEqual([null, null, null]);
  });

  it("a queued Copilot batch for the other company ends with every entity failed once, with the message — no retry, no ledger row, no draft", async () => {
    const mark = await lastLedgerId();
    const start = await call("POST", "/ai/copilot/batch", other.token, { entityType: "contact", outputType: "email" });
    expect(start.status).toBe(202);
    expect(start.body.total).toBeGreaterThan(0);
    let done: any = null;
    await waitFor(async () => {
      done = await (await api("GET", `/ai/copilot/batch/${start.body.id}`, other.token)).json();
      return done.status === "completed";
    }, "the batch to finish", 10_000);
    expect(done.failed).toBe(start.body.total);
    expect(done.succeeded).toBe(0);
    expect(done.errors.every((e: any) => e.message === NOT_AUTHORIZED_MESSAGE)).toBe(true);
    await sleep(500);
    expect(await ledgerSince(other.companyId, mark)).toEqual([]);
    expect(await db.select().from(aiCopilotOutputsTable).where(eq(aiCopilotOutputsTable.companyId, other.companyId))).toEqual([]);
  });

  it("the fallback is never reached by a refused company: with the primary down, the listed company falls back, the other gets 403 and no row of either provider", async () => {
    await setPolicy(sim({ claude: "stub-unavailable", gemini: "stub-model", fallback: true }));
    const mark = await lastLedgerId();
    const served = await scan(allowed);
    expect([200, 201]).toContain(served.status);
    await waitFor(async () => (await ledgerSince(allowed.companyId, mark)).length >= 2, "both attempt rows");
    expect(brief(await ledgerSince(allowed.companyId, mark))).toEqual(["anthropic/stub-unavailable/error", "gemini/stub-model/success/fb"]);
    expectRefused(await scan(other), "scan with the primary down");
    await sleep(300);
    expect((await allLedgerSince(mark)).filter((r) => r.companyId !== allowed.companyId)).toEqual([]);
    await setPolicy(sim());
  });

  it("refused requests consume nothing: after more refusals than the per-user AI window allows, the first request once listed is served (not 429)", async () => {
    const callPrep = () => call("POST", `/ai/copilot/contact/${other.contactId}/call_prep`, other.token, { language: "en", regenerate: true });
    // Call preparation is a "heavy" feature: 10 requests per user per minute. Twelve refusals…
    for (let i = 0; i < 12; i++) expectRefused(await callPrep(), `refusal ${i + 1}`);
    // …and once the company is listed, its first request is served, not rate-limited.
    await setRestriction(true, [allowed.companyId, other.companyId]);
    const mark = await lastLedgerId();
    const first = await callPrep();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.source).toBe("ai");
    expect([first.body.provider, first.body.model]).toEqual(["anthropic", "stub-model"]);
    const served = await scan(other);
    expect([200, 201], JSON.stringify(served.body)).toContain(served.status);
    await waitFor(async () => (await ledgerSince(other.companyId, mark)).length >= 2, "the served rows");
    expect(brief(await ledgerSince(other.companyId, mark))).toEqual(["anthropic/stub-model/success", "anthropic/stub-model/success"]);
  });
});

describe("C — widening, narrowing and lifting take effect at once; tenants stay isolated", () => {
  it("removing a company from the list refuses it again at once; the company still listed keeps working", async () => {
    await setRestriction(true, [other.companyId]);
    expectRefused(await scan(allowed), "the company removed from the list");
    expect([200, 201]).toContain((await scan(other)).status);
    expect((await (await api("GET", "/ai/health", allowed.token)).json()).status).toBe("not_authorized");
  });

  it("an empty list with the mode on closes AI for everyone — and says so in the confirmation", async () => {
    const before = await status();
    const held = await putRestriction({ acceptanceRestricted: true, allowedCompanyIds: [] }, before.restriction.version);
    expect(held.status).toBe(409);
    const body = await held.json();
    expect(body.context.warnings.join(" ")).toMatch(/allow-list will be empty/);
    expect(body.context.disablesAllAi).toBe(true);
    await setRestriction(true, []);
    expectRefused(await scan(allowed), "empty list, listed before");
    expectRefused(await scan(other), "empty list, other");
  });

  it("a company cannot borrow another company's place on the list: a listed tenant's records are 404 to the other tenant", async () => {
    await setRestriction(true, [allowed.companyId]);
    expect((await api("POST", `/contacts/${allowed.contactId}/enrich`, other.token, {})).status).toBe(404);
    expect((await api("POST", `/ai/copilot/contact/${allowed.contactId}/email`, other.token, { language: "en" })).status).toBe(404);
    expect((await api("POST", `/contacts/${other.contactId}/enrich`, other.token, {})).status).toBe(403);
  });

  it("the Platform Owner still cannot reach tenant AI routes (the firewall is unchanged by the list)", async () => {
    for (const [method, path, body] of [
      ["POST", "/scans", { imageData: await freshImage(), appLanguage: "en" }],
      ["POST", `/contacts/${allowed.contactId}/enrich`, {}],
      ["POST", "/ai/assistant/conversations", {}],
      ["GET", "/ai/health", undefined],
    ] as const) {
      const res = await api(method, path, platformToken, body);
      expect(res.status, path).toBe(403);
      expect((await res.json()).code ?? null, path).not.toBe(NOT_AUTHORIZED);
    }
  });

  it("lifting the restriction (explicit, confirmed) restores AI for every company", async () => {
    const before = await status();
    const held = await putRestriction({ acceptanceRestricted: false, allowedCompanyIds: [allowed.companyId] }, before.restriction.version);
    expect(held.status).toBe(409);
    expect((await held.json()).context.warnings.join(" ")).toMatch(/will be lifted: every company will be able to use AI/);
    await setRestriction(false, []);
    const mark = await lastLedgerId();
    expect([200, 201]).toContain((await scan(other)).status);
    expect([200, 201]).toContain((await scan(allowed)).status);
    await waitFor(async () => (await ledgerSince(other.companyId, mark)).length >= 1, "the other company served");
    expect((await (await api("GET", "/ai/health", other.token)).json()).status).toBe("ok");
    const usage = await (await api("GET", "/ai/usage", other.token)).json();
    expect(JSON.stringify(usage)).not.toContain("QA AIAllow Allowed");
  });
});
