// Restricted acceptance mode — the Platform Owner's AI allow-list of companies.
//
// Two layers, no live API, no database, no provider:
//
//   • the restriction (src/ai/policy.ts and services/platform-ai.service.ts): a document
//     of its OWN under the settings key "ai_acceptance_restriction" — never part of the
//     provider policy, so a release that predates it can neither read nor rewrite it;
//     off while never saved; strict validation; anything stored that is not exactly what
//     this application writes closes AI for every company; its own version, confirmation
//     and audit action;
//   • the execution seam (src/lib/ai.ts) with the real platform AI service in front of a
//     fake settings repository: a company that is not on the list is refused with
//     403 AI_TENANT_NOT_AUTHORIZED BEFORE the rate limiter, the tenant gates, the
//     duplicate cache, the spending limit, the budget reservation, the provider and its
//     fallback — and nothing is written to the ledger. The provider registry is a fake
//     whose calls are counted; nothing can reach a real provider.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const RESTRICTION_KEY = "ai_acceptance_restriction";
const POLICY_KEY = "ai_providers";

const store = vi.hoisted(() => ({ rows: new Map<string, { key: string; value: unknown; version: number; updatedAt: Date; updatedBy: number }>(), available: true }));
const repo = vi.hoisted(() => ({
  readSetting: vi.fn(),
  writeSetting: vi.fn(),
  userNames: vi.fn(async () => new Map<number, string>()),
  companyNames: vi.fn(async (ids: number[]) => new Map<number, string>(ids.filter((id) => id < 1000).map((id) => [id, `Synthetic ${id}`]))),
  monthUsageByProvider: vi.fn(async () => []),
  monthSpendOfProvider: vi.fn(async () => 0),
  activePlatformOwnerIds: vi.fn(async () => [] as number[]),
  platformAlertSent: vi.fn(async () => false),
  isUndefinedTable: vi.fn(() => false),
}));
vi.mock("../src/repositories/platform-settings.repository.js", () => repo);
vi.mock("../src/services/notifications.service.js", () => ({ createNotification: vi.fn(async () => undefined) }));

// The tenant-side AI service: gates, budget reservation and the ledger are fakes whose
// calls are counted. Every tenant has default settings (enabled, no budget).
const aiService = vi.hoisted(() => ({
  ensureAiAllowed: vi.fn(async () => undefined),
  resolveSettings: vi.fn(async (companyId: number) => ({ companyId, provider: "gemini", model: "gemini-2.5-flash", monthlyCostBudgetMicroUsd: null })),
  recordInvocation: vi.fn(async () => true),
  reserveBudgetIfConfigured: vi.fn(async () => true),
  releaseBudgetReservation: vi.fn(async () => undefined),
}));
vi.mock("../src/services/ai.service.js", () => aiService);
vi.mock("../src/lib/ai-alerts.js", () => ({ checkBudgetThresholds: vi.fn(async () => undefined) }));

// The AI rate limiter, counted (it lets everything through).
const rateLimit = vi.hoisted(() => ({ check: vi.fn(() => null) }));
vi.mock("../src/ai/rate-limit.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/ai/rate-limit.js")>();
  return { ...real, checkAiRateLimit: rateLimit.check };
});

// Both providers "have a key"; each call is counted, and what it answers is set per test.
const providers = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock("../src/ai/providers/index.js", () => {
  const fake = (name: string) => ({ name, isConfigured: () => true, generate: (req: { model: string }) => providers.generate(name, req) });
  return {
    getProvider: (name: string) => fake(name),
    providerFor: (name: string) => fake(name),
    stubRegistered: () => false,
    isRealProvider: (n: unknown) => n === "anthropic" || n === "gemini",
    availableProviders: () => ["gemini", "anthropic"],
    REAL_PROVIDERS: ["anthropic", "gemini"],
  };
});

import * as platformAi from "../src/services/platform-ai.service.js";
import * as ai from "../src/lib/ai.js";
import { logger } from "../src/lib/logger.js";
import { AppError } from "../src/middlewares/errorHandler.js";
import { AiProviderError } from "../src/ai/types.js";
import {
  CLOSED,
  MAX_ALLOWED_COMPANIES,
  UNRESTRICTED,
  accessImpact,
  defaultPolicy,
  parseStoredPolicy,
  parseStoredRestriction,
  tenantAuthorized,
  validateRestriction,
  type AcceptanceRestriction,
} from "../src/ai/policy.js";

const catalog = platformAi.catalog;
const ACTOR = { userId: 1, userName: "owner@example.test", ipAddress: null };
const ALLOWED = 101;
const OTHER = 202;

/** A complete provider policy: Claude primary, Gemini fallback, both on real (priced) models. */
function clientPolicy(over: Record<string, unknown> = {}): Record<string, unknown> {
  const d = defaultPolicy(catalog);
  return {
    providers: { anthropic: { ...d.providers.anthropic }, gemini: { ...d.providers.gemini } },
    primary: "anthropic",
    fallbackEnabled: true,
    alertThresholdPct: 80,
    tenantOverrides: [],
    ...over,
  };
}

function storeRow(key: string, value: unknown, version = 3): void {
  store.rows.set(key, { key, value, version, updatedAt: new Date(), updatedBy: 1 });
  platformAi.invalidatePolicyCache();
}
function restrict(r: AcceptanceRestriction | Record<string, unknown> | null, version = 3): void {
  if (r === null) store.rows.delete(RESTRICTION_KEY);
  else storeRow(RESTRICTION_KEY, r, version);
  platformAi.invalidatePolicyCache();
}

async function rejection(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return err as AppError;
  }
  throw new Error("expected a rejection");
}

const okAnswer = (name: string, req: { model: string }) => ({ text: JSON.stringify({ score: 77, temperature: "hot", reasoning: "synthetic", confidence: 90, firstName: "Synthetic" }), usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, model: req.model, provider: name });

beforeEach(() => {
  vi.clearAllMocks();
  store.rows.clear();
  store.available = true;
  // The settings table: one row per key, read and written by key.
  repo.readSetting.mockImplementation(async (key: string) => ({ available: store.available, row: store.rows.get(key) ?? null }));
  repo.writeSetting.mockImplementation(async (p: { key: string; value: Record<string, unknown>; expectedVersion: number }) => {
    const current = store.rows.get(p.key)?.version ?? 0;
    if (current !== p.expectedVersion) return { status: "conflict", currentVersion: current };
    const row = { key: p.key, value: p.value, version: current + 1, updatedAt: new Date(), updatedBy: 1 };
    store.rows.set(p.key, row);
    return { status: "ok", row };
  });
  repo.companyNames.mockImplementation(async (ids: number[]) => new Map<number, string>(ids.filter((id) => id < 1000).map((id) => [id, `Synthetic ${id}`])));
  providers.generate.mockImplementation(async (name: string, req: { model: string }) => okAnswer(name, req));
  platformAi.invalidatePolicyCache();
  platformAi.resetPlatformSpendCache();
  platformAi.resetRefusalLog();
});

afterEach(() => {
  vi.useRealTimers();
});

// ═════════════════════════════════════════════════════════════════════════════════════════

describe("the rule", () => {
  it("is off while nothing has been saved: every company — and a system call — may use AI", () => {
    expect(UNRESTRICTED).toEqual({ acceptanceRestricted: false, allowedCompanyIds: [] });
    expect(tenantAuthorized(UNRESTRICTED, OTHER)).toBe(true);
    expect(tenantAuthorized(UNRESTRICTED, null)).toBe(true);
  });

  it("while on: only a listed company; never an unlisted one, never a call without a company; an empty list refuses everyone", () => {
    const on = { acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] };
    expect(tenantAuthorized(on, ALLOWED)).toBe(true);
    expect(tenantAuthorized(on, OTHER)).toBe(false);
    expect(tenantAuthorized(on, null)).toBe(false);
    expect(tenantAuthorized(on, undefined)).toBe(false);
    expect(tenantAuthorized(CLOSED, ALLOWED)).toBe(false);
    expect(tenantAuthorized({ acceptanceRestricted: false, allowedCompanyIds: [ALLOWED] }, OTHER)).toBe(true);
  });

  it("is not part of the provider policy: that document neither carries nor reads it", () => {
    expect(Object.keys(defaultPolicy(catalog)).sort()).toEqual(["alertThresholdPct", "fallbackEnabled", "primary", "providers", "tenantOverrides"]);
    // Fields left inside "ai_providers" by an unreleased build are ignored — they can neither widen nor narrow anything.
    const p = parseStoredPolicy({ ...clientPolicy(), acceptanceRestricted: false, allowedCompanyIds: [OTHER] }, catalog);
    expect(p).not.toHaveProperty("acceptanceRestricted");
    expect(p).not.toHaveProperty("allowedCompanyIds");
  });
});

describe("a stored restriction: exactly what this application writes, or AI is closed", () => {
  it("reads a valid document as it is", () => {
    expect(parseStoredRestriction({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 7] })).toEqual({ value: { acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 7] }, damaged: false });
    expect(parseStoredRestriction({ acceptanceRestricted: false, allowedCompanyIds: [] })).toEqual({ value: UNRESTRICTED, damaged: false });
  });

  it("anything else — not an object, a missing or non-boolean flag, a bad list, an extra key — is damage: restricted with an empty list", () => {
    const damaged = [
      null,
      "x",
      [],
      42,
      {},
      { acceptanceRestricted: "false", allowedCompanyIds: [] },
      { acceptanceRestricted: false },
      { allowedCompanyIds: [] },
      { acceptanceRestricted: false, allowedCompanyIds: "all" },
      { acceptanceRestricted: false, allowedCompanyIds: [ALLOWED, "7"] },
      { acceptanceRestricted: false, allowedCompanyIds: [0] },
      { acceptanceRestricted: false, allowedCompanyIds: [ALLOWED, ALLOWED] },
      { acceptanceRestricted: false, allowedCompanyIds: Array.from({ length: MAX_ALLOWED_COMPANIES + 1 }, (_, i) => i + 1) },
      { acceptanceRestricted: false, allowedCompanyIds: [], extra: true },
    ];
    for (const raw of damaged) {
      expect(parseStoredRestriction(raw), JSON.stringify(raw)?.slice(0, 60)).toEqual({ value: CLOSED, damaged: true });
    }
  });
});

describe("a save is validated strictly", () => {
  it("accepts the mode and a list of company ids", () => {
    expect(validateRestriction({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 7] })).toEqual({ ok: true, value: { acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 7] } });
  });

  it("refuses a wrong type, a missing field, a list that is not a list, a bad id, a duplicate and an oversized list — naming the field", () => {
    const issues = (input: Record<string, unknown>) => {
      const r = validateRestriction(input);
      return r.ok ? [] : r.issues.map((i) => `${i.field}:${i.code}`);
    };
    expect(issues({ acceptanceRestricted: "true", allowedCompanyIds: [] })).toEqual(["acceptanceRestricted:POLICY_RESTRICTION_INVALID"]);
    expect(issues({ allowedCompanyIds: [] })).toEqual(["acceptanceRestricted:POLICY_RESTRICTION_INVALID"]);
    expect(issues({ acceptanceRestricted: true })).toEqual(["allowedCompanyIds:POLICY_ALLOWED_COMPANIES_INVALID"]);
    expect(issues({ acceptanceRestricted: true, allowedCompanyIds: ALLOWED })).toEqual(["allowedCompanyIds:POLICY_ALLOWED_COMPANIES_INVALID"]);
    expect(issues({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, "7", 0, 1.5] })).toEqual([
      "allowedCompanyIds.1:POLICY_ALLOWED_COMPANY_INVALID",
      "allowedCompanyIds.2:POLICY_ALLOWED_COMPANY_INVALID",
      "allowedCompanyIds.3:POLICY_ALLOWED_COMPANY_INVALID",
    ]);
    expect(issues({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 7, ALLOWED] })).toEqual(["allowedCompanyIds.2:POLICY_ALLOWED_COMPANY_DUPLICATE"]);
    expect(issues({ acceptanceRestricted: true, allowedCompanyIds: Array.from({ length: MAX_ALLOWED_COMPANIES + 1 }, (_, i) => i + 1) })).toEqual(["allowedCompanyIds:POLICY_ALLOWED_COMPANIES_TOO_MANY"]);
    expect(issues({ acceptanceRestricted: true, allowedCompanyIds: [], allowedCompanyNames: ["x"] })).toEqual(["allowedCompanyNames:POLICY_UNKNOWN_FIELD"]);
  });
});

describe("what a change does (the confirmation)", () => {
  const on = (ids: number[]) => ({ acceptanceRestricted: true, allowedCompanyIds: ids });

  it("turning it on (with a list, and with an empty list — which closes AI for everyone)", () => {
    const withList = accessImpact(UNRESTRICTED, on([ALLOWED]));
    expect(withList.warnings.join(" ")).toMatch(/Restricted acceptance mode will be on: AI serves only the 1 company on the allow-list/);
    expect(withList.closesEveryTenant).toBe(false);
    const empty = accessImpact(UNRESTRICTED, on([]));
    expect(empty.warnings.join(" ")).toMatch(/empty allow-list: every AI request of every company is refused/);
    expect(empty.closesEveryTenant).toBe(true);
  });

  it("lifting it, adding and removing companies; nothing for the list while the mode is off", () => {
    expect(accessImpact(on([ALLOWED]), UNRESTRICTED).warnings.join(" ")).toMatch(/will be lifted: every company will be able to use AI/);
    expect(accessImpact(on([ALLOWED]), on([ALLOWED, 7, 8])).warnings.join(" ")).toMatch(/2 companies will be added to the AI allow-list/);
    expect(accessImpact(on([ALLOWED, 7]), on([ALLOWED])).warnings.join(" ")).toMatch(/1 company will be removed from the AI allow-list/);
    const emptied = accessImpact(on([ALLOWED]), on([]));
    expect(emptied.warnings.join(" ")).toMatch(/allow-list will be empty/);
    expect(emptied.closesEveryTenant).toBe(true);
    expect(accessImpact(on([ALLOWED]), on([ALLOWED])).warnings).toEqual([]);
    expect(accessImpact(UNRESTRICTED, { acceptanceRestricted: false, allowedCompanyIds: [ALLOWED] }).warnings).toEqual([]);
  });

  it("no warning names a company or a list entry", () => {
    const all = [accessImpact(UNRESTRICTED, on([ALLOWED, 7])), accessImpact(on([ALLOWED]), on([7])), accessImpact(on([ALLOWED]), UNRESTRICTED)].flatMap((i) => i.warnings).join(" ");
    expect(all).not.toMatch(new RegExp(`\\b(${ALLOWED}|7)\\b`));
  });
});

describe("the stored restriction, read by the service", () => {
  it("never saved, or no settings table yet: no restriction", async () => {
    expect(await platformAi.getRestrictionState({ fresh: true })).toMatchObject({ value: UNRESTRICTED, version: 0, persisted: false, damaged: false, storage: "ok" });
    store.available = false;
    platformAi.invalidatePolicyCache();
    expect(await platformAi.getRestrictionState({ fresh: true })).toMatchObject({ value: UNRESTRICTED, persisted: false, storage: "unavailable" });
  });

  it("is read from its own key — the provider policy's row is never consulted for it", async () => {
    storeRow(POLICY_KEY, { ...clientPolicy(), acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    expect((await platformAi.getRestrictionState({ fresh: true })).value).toEqual(UNRESTRICTED);
    expect(repo.readSetting).toHaveBeenCalledWith(RESTRICTION_KEY);
  });

  it("a damaged row closes AI for every company, logs an error, and the status says so", async () => {
    const error = vi.spyOn(logger, "error");
    restrict({ acceptanceRestricted: "no", allowedCompanyIds: [ALLOWED] } as Record<string, unknown>, 6);
    const state = await platformAi.getRestrictionState({ fresh: true });
    expect(state).toMatchObject({ value: CLOSED, damaged: true, persisted: true, version: 6 });
    expect(error).toHaveBeenCalled();
    expect(await platformAi.tenantAuthorizedNow(ALLOWED)).toBe(false);
    const s = await platformAi.getStatus();
    expect(s.policy.acceptanceRestricted).toBe(true);
    expect(s.policy.allowedCompanies).toEqual([]);
    expect(s.restriction).toMatchObject({ version: 6, persisted: true, damaged: true });
    expect(s.effective.notes.join(" ")).toMatch(/could not be read: AI is closed for every company/);
    error.mockRestore();
  });

  it("cannot be read: the last known restriction stays in effect; with none known, AI fails closed (503)", async () => {
    restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    await platformAi.getRestrictionState({ fresh: true });
    repo.readSetting.mockRejectedValue(new Error("synthetic database outage"));
    expect((await platformAi.getRestrictionState({ fresh: true })).value.allowedCompanyIds).toEqual([ALLOWED]);
    platformAi.invalidatePolicyCache();
    const err = await rejection(platformAi.getRestrictionState({ fresh: true }));
    expect([err.statusCode, err.code]).toEqual([503, "AI_POLICY_UNREADABLE"]);
  });
});

describe("the save: its own document, version, confirmation and audit", () => {
  const save = (body: { acceptanceRestricted: unknown; allowedCompanyIds: unknown; expectedVersion: number; confirm?: boolean }) => platformAi.updateRestriction(ACTOR, body);

  it("turning the mode on is held back until confirmed, then stored under its own key with its own audit action", async () => {
    const held = await rejection(save({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED], expectedVersion: 0 }));
    expect([held.statusCode, held.code]).toEqual([409, "AI_POLICY_CONFIRMATION_REQUIRED"]);
    expect((held.details as { warnings: string[] }).warnings.join(" ")).toMatch(/AI serves only the 1 company/);
    expect(repo.writeSetting).not.toHaveBeenCalled();

    const s = await save({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED], expectedVersion: 0, confirm: true });
    expect(repo.writeSetting).toHaveBeenCalledTimes(1);
    const written = repo.writeSetting.mock.calls[0][0] as { key: string; value: Record<string, unknown>; audit: { action: string; metadata: Record<string, unknown> } };
    expect(written.key).toBe(RESTRICTION_KEY);
    expect(written.value).toEqual({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    expect(written.audit.action).toBe("platform.ai_acceptance_restriction.update");
    expect(written.audit.metadata).toMatchObject({ changed: ["acceptanceRestricted", "allowedCompanyIds"], confirmed: true, before: UNRESTRICTED, after: { acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] } });
    expect(s.restriction).toMatchObject({ version: 1, persisted: true, damaged: false });
    expect(s.policy.allowedCompanies).toEqual([{ companyId: ALLOWED, companyName: `Synthetic ${ALLOWED}` }]);
    expect(s.version).toBe(0); // the provider policy is untouched
    expect(store.rows.has(POLICY_KEY)).toBe(false);
  });

  it("a stale version is refused (409) before anything is written", async () => {
    restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] }, 3);
    const stale = await rejection(save({ acceptanceRestricted: false, allowedCompanyIds: [], expectedVersion: 2, confirm: true }));
    expect([stale.statusCode, stale.code]).toEqual([409, "AI_POLICY_VERSION_CONFLICT"]);
    expect(repo.writeSetting).not.toHaveBeenCalled();
  });

  it("a company added to the list must exist; one listed before and since deleted is dropped without a confirmation", async () => {
    restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 5000] }, 3);
    const unknown = await rejection(save({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 5000, 6000], expectedVersion: 3, confirm: true }));
    expect(unknown.statusCode).toBe(400);
    expect((unknown.details as { issues: Array<{ field: string; code: string }> }).issues[0]).toMatchObject({ field: "allowedCompanyIds.2", code: "POLICY_ALLOWED_COMPANY_UNKNOWN" });
    expect(repo.writeSetting).not.toHaveBeenCalled();

    await save({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 5000], expectedVersion: 3 });
    const written = repo.writeSetting.mock.calls[0][0] as { value: Record<string, unknown>; audit: { metadata: Record<string, unknown> } };
    expect(written.value.allowedCompanyIds).toEqual([ALLOWED]);
    expect(written.audit.metadata.droppedAllowedCompanies).toEqual([5000]);
    expect(written.audit.metadata.warnings).toEqual([]);
  });

  it("the list may be prepared while the mode is off without a confirmation; switching it on then is confirmed", async () => {
    await save({ acceptanceRestricted: false, allowedCompanyIds: [ALLOWED], expectedVersion: 0 });
    expect(repo.writeSetting).toHaveBeenCalledTimes(1);
    const held = await rejection(save({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED], expectedVersion: 1 }));
    expect(held.code).toBe("AI_POLICY_CONFIRMATION_REQUIRED");
  });

  it("closing the list to everyone is announced as 'AI off' only where a provider could serve before", async () => {
    restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] }, 3);
    const held = await rejection(save({ acceptanceRestricted: true, allowedCompanyIds: [], expectedVersion: 3 }));
    expect((held.details as { disablesAllAi: boolean }).disablesAllAi).toBe(true);
    // Both providers disabled: nothing could serve anyway — the warning stays, the alarm does not.
    storeRow(POLICY_KEY, { ...clientPolicy(), providers: { anthropic: { ...defaultPolicy(catalog).providers.anthropic, enabled: false }, gemini: { ...defaultPolicy(catalog).providers.gemini, enabled: false } } });
    const quiet = await rejection(save({ acceptanceRestricted: true, allowedCompanyIds: [], expectedVersion: 3 }));
    expect((quiet.details as { disablesAllAi: boolean }).disablesAllAi).toBe(false);
  });

  it("a damaged row is replaced by the next save (and the audit says so)", async () => {
    restrict({ broken: true } as Record<string, unknown>, 9);
    await save({ acceptanceRestricted: true, allowedCompanyIds: [], expectedVersion: 9 });
    const written = repo.writeSetting.mock.calls[0][0] as { value: Record<string, unknown>; audit: { metadata: Record<string, unknown> } };
    expect(written.value).toEqual({ acceptanceRestricted: true, allowedCompanyIds: [] });
    expect(written.audit.metadata.replacedDamagedValue).toBe(true);
    expect((await platformAi.getRestrictionState({ fresh: true })).damaged).toBe(false);
  });

  it("no settings table yet: refused with 503, nothing written", async () => {
    store.available = false;
    platformAi.invalidatePolicyCache();
    const err = await rejection(save({ acceptanceRestricted: true, allowedCompanyIds: [], expectedVersion: 0, confirm: true }));
    expect([err.statusCode, err.code]).toEqual([503, "AI_POLICY_STORAGE_UNAVAILABLE"]);
    expect(repo.writeSetting).not.toHaveBeenCalled();
  });

  it("saving the provider policy never touches the restriction — and the fields are not accepted there", async () => {
    restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] }, 4);
    const refused = await rejection(platformAi.updatePolicy(ACTOR, { policy: { ...clientPolicy(), acceptanceRestricted: false }, expectedVersion: 0, confirm: true }));
    expect(refused.statusCode).toBe(400);
    expect((refused.details as { issues: Array<{ code: string }> }).issues[0].code).toBe("POLICY_UNKNOWN_FIELD");
    await platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ alertThresholdPct: 90 }), expectedVersion: 0 });
    const written = repo.writeSetting.mock.calls.map((c) => (c[0] as { key: string }).key);
    expect(written).toEqual([POLICY_KEY]);
    expect(Object.keys((store.rows.get(POLICY_KEY)!.value as Record<string, unknown>))).not.toContain("acceptanceRestricted");
    expect((await platformAi.getRestrictionState({ fresh: true })).value).toEqual({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
  });
});

// ── The execution seam ──────────────────────────────────────────────────────────────────

describe("the execution seam refuses a company outside the allow-list before anything else", () => {
  const restricted = () => restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
  const nothingHappened = () => {
    expect(rateLimit.check).not.toHaveBeenCalled();
    expect(aiService.ensureAiAllowed).not.toHaveBeenCalled();
    expect(aiService.resolveSettings).not.toHaveBeenCalled();
    expect(aiService.reserveBudgetIfConfigured).not.toHaveBeenCalled();
    expect(aiService.recordInvocation).not.toHaveBeenCalled();
    expect(repo.monthSpendOfProvider).not.toHaveBeenCalled();
    expect(providers.generate).not.toHaveBeenCalled();
  };

  it("lead scoring (the background job on contact creation) for an unlisted company: 403, no rate count, no gate, no reservation, no provider, no ledger row", async () => {
    restricted();
    const err = await rejection(ai.scoreLead({ firstName: "Synthetic" }, null, { companyId: OTHER, userId: 9 }));
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe("AI_TENANT_NOT_AUTHORIZED");
    expect(err.message).toBe("AI is not enabled for your organization yet.");
    expect(err.details).toBeUndefined();
    nothingHappened();
  });

  it("every feature family is refused the same way — card reading, enrichment, assignee, insights, copilot, workflow, executive, assistant", async () => {
    restricted();
    const ctx = () => ({ companyId: OTHER, userId: 9 });
    const image = `data:image/jpeg;base64,${"A".repeat(200)}`;
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["card_extraction", () => ai.extractCardData(image, "en", ctx())],
      ["contact_enrichment", () => ai.enrichContact({ firstName: "S" }, ctx())],
      ["assignee_recommendation", () => ai.recommendAssignee({}, [{ id: 1, name: "S", openLeads: 0 }], ctx())],
      ["lead_intelligence", () => ai.analyzeLeadIntelligence("ctx", ctx())],
      ["company_intelligence", () => ai.analyzeCompanyIntelligence("ctx", ctx())],
      ["contact_intelligence", () => ai.analyzeContactIntelligence("ctx", ctx())],
      ["smart_classification", () => ai.classifyEntity("ctx", ctx())],
      ["opportunity_potential", () => ai.analyzeOpportunity("ctx", ctx())],
      ["email_composer", () => ai.composeEmail("ctx", "en", ctx())],
      ["whatsapp_composer", () => ai.composeWhatsapp("ctx", "ar", ctx())],
      ["call_preparation", () => ai.prepareCall("ctx", ctx())],
      ["meeting_preparation", () => ai.prepareMeeting("ctx", ctx())],
      ["proposal_assistant", () => ai.draftProposal("ctx", "en", ctx())],
      ["followup_suggestions", () => ai.phraseFollowup("ctx", "en", ctx())],
      ["sales_coaching", () => ai.coachDeal("ctx", ctx())],
      ["conversation_summary", () => ai.summarizeConversation("ctx", ctx())],
      ["workflow_next_action", () => ai.phraseWorkflowNextAction("ctx", "en", ctx())],
      ["workflow_routing", () => ai.phraseWorkflowRouting("ctx", "en", ctx())],
      ["workflow_progression", () => ai.phraseWorkflowProgression("ctx", "en", ctx())],
      ["workflow_reminder", () => ai.phraseWorkflowReminder("ctx", "en", ctx())],
      ["workflow_task", () => ai.phraseWorkflowTask("ctx", "en", ctx())],
      ["executive_summary", () => ai.phraseExecutiveSummary("ctx", "en", ctx())],
      ["executive_forecast", () => ai.phraseExecutiveForecast("ctx", "en", ctx())],
      ["assistant_answer", () => ai.phraseAssistantAnswer("ctx", "en", ctx())],
    ];
    for (const [feature, call] of calls) {
      const err = await rejection(call());
      expect(err.code, feature).toBe("AI_TENANT_NOT_AUTHORIZED");
    }
    nothingHappened();
  });

  it("a call without a company (a system call) is refused while the mode is on", async () => {
    restricted();
    expect((await rejection(ai.scoreLead({ firstName: "S" }))).code).toBe("AI_TENANT_NOT_AUTHORIZED");
    expect((await rejection(ai.scoreLead({ firstName: "S" }, null, { userId: 9 }))).code).toBe("AI_TENANT_NOT_AUTHORIZED");
    nothingHappened();
  });

  it("a damaged stored restriction refuses everyone, the listed company included", async () => {
    restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, "x"] } as Record<string, unknown>);
    expect((await rejection(ai.scoreLead({ firstName: "S" }, null, { companyId: ALLOWED, userId: 9 }))).code).toBe("AI_TENANT_NOT_AUTHORIZED");
    nothingHappened();
  });

  it("the listed company is served as before — through the gates, the rate limiter, the reservation and the ledger", async () => {
    restricted();
    const result = await ai.scoreLead({ firstName: "Synthetic" }, null, { companyId: ALLOWED, userId: 9 });
    expect(result.score).toBe(77);
    expect(rateLimit.check).toHaveBeenCalledTimes(1);
    expect(aiService.ensureAiAllowed).toHaveBeenCalledWith(ALLOWED, "lead_scoring");
    expect(providers.generate).toHaveBeenCalledTimes(1);
    expect(providers.generate.mock.calls[0][0]).toBe("anthropic");
    expect(aiService.recordInvocation).toHaveBeenCalledWith(expect.objectContaining({ status: "success", provider: "anthropic" }));
  });

  it("the fallback is never reached by a refused company, and still works for a listed one", async () => {
    restricted();
    providers.generate.mockImplementation(async (name: string, req: { model: string }) => {
      if (name === "anthropic") throw new AiProviderError("anthropic", "unavailable", "synthetic outage", { status: 503 });
      return okAnswer(name, req);
    });
    expect((await rejection(ai.extractCardData(`data:image/jpeg;base64,${"A".repeat(200)}`, "en", { companyId: OTHER, userId: 9 }))).code).toBe("AI_TENANT_NOT_AUTHORIZED");
    nothingHappened();

    const served = await ai.extractCardData(`data:image/jpeg;base64,${"B".repeat(200)}`, "en", { companyId: ALLOWED, userId: 9 });
    expect(served.fields.firstName).toBe("Synthetic");
    expect(providers.generate.mock.calls.map((c) => c[0])).toEqual(["anthropic", "gemini"]);
  });

  it("a refused company never gets an answer from the duplicate cache either (the gate comes first)", async () => {
    const ctx = { companyId: OTHER, userId: 9, entityType: "contact", entityId: 1 };
    await ai.analyzeContactIntelligence("same context", ctx);
    expect(providers.generate).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    restricted();
    expect((await rejection(ai.analyzeContactIntelligence("same context", { ...ctx }))).code).toBe("AI_TENANT_NOT_AUTHORIZED");
    nothingHappened();
  });

  it("unrestricted (never saved, or the mode lifted): every company is served exactly as before", async () => {
    await ai.scoreLead({ firstName: "Unrestricted-1" }, null, { companyId: OTHER, userId: 9 });
    await ai.scoreLead({ firstName: "Unrestricted-2" });
    restrict({ acceptanceRestricted: false, allowedCompanyIds: [ALLOWED] });
    await ai.scoreLead({ firstName: "Unrestricted-3" }, null, { companyId: OTHER, userId: 9 });
    expect(providers.generate).toHaveBeenCalledTimes(3);
  });

  it("the restriction cannot be read and none is known: AI fails closed (503), nothing is called", async () => {
    repo.readSetting.mockRejectedValue(new Error("synthetic database outage"));
    platformAi.invalidatePolicyCache();
    const err = await rejection(ai.scoreLead({ firstName: "S" }, null, { companyId: ALLOWED, userId: 9 }));
    expect([err.statusCode, err.code]).toEqual([503, "AI_POLICY_UNREADABLE"]);
    nothingHappened();
  });
});

describe("refusals cannot flood the log", () => {
  it("one WARN per company per minute, with safe metadata only and the number of refusals it stands for", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
    restrict({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    const refusals = () => warn.mock.calls.filter((c) => String(c[1]).includes("restricted acceptance mode"));
    for (let i = 0; i < 25; i++) await rejection(ai.scoreLead({ firstName: `S${i}` }, null, { companyId: OTHER, userId: 9 }));
    expect(refusals()).toHaveLength(1);
    expect(refusals()[0][0]).toEqual({ feature: "lead_scoring", companyId: OTHER, code: "AI_TENANT_NOT_AUTHORIZED", suppressedSincePrevious: 0 });
    // Another company has its own window.
    await rejection(ai.scoreLead({ firstName: "T" }, null, { companyId: OTHER + 1, userId: 9 }));
    expect(refusals()).toHaveLength(2);
    // A minute later: one more line, carrying the 24 refusals it did not log.
    vi.setSystemTime(new Date("2026-12-03T10:01:01Z"));
    await rejection(ai.enrichContact({ firstName: "S" }, { companyId: OTHER, userId: 9 }));
    expect(refusals()).toHaveLength(3);
    expect(refusals()[2][0]).toEqual({ feature: "contact_enrichment", companyId: OTHER, code: "AI_TENANT_NOT_AUTHORIZED", suppressedSincePrevious: 24 });
    expect(JSON.stringify(refusals())).not.toMatch(new RegExp(`${ALLOWED}|Synthetic|anthropic|gemini|claude`, "i"));
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });
});

describe("what callers do with the refusal", () => {
  it("a feature that soft-degrades records the skip at debug — no 'AI request failed' error, nothing per entity at info", () => {
    const debug = vi.spyOn(logger, "debug");
    const info = vi.spyOn(logger, "info");
    const error = vi.spyOn(logger, "error");
    ai.logAiError("lead-scoring", new AppError(403, platformAi.AI_TENANT_NOT_AUTHORIZED_MESSAGE, { code: platformAi.AI_TENANT_NOT_AUTHORIZED }));
    expect(error).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith({ context: "lead-scoring", code: "AI_TENANT_NOT_AUTHORIZED" }, expect.stringContaining("skipped"));
    ai.logAiError("lead-scoring", new Error("synthetic provider failure"));
    expect(error).toHaveBeenCalledTimes(1);
    debug.mockRestore();
    info.mockRestore();
    error.mockRestore();
  });

  it("the capture paths add what still works; the status and the code are unchanged", () => {
    const hinted = ai.withCaptureHint(new AppError(403, platformAi.AI_TENANT_NOT_AUTHORIZED_MESSAGE, { code: platformAi.AI_TENANT_NOT_AUTHORIZED }));
    expect(hinted.statusCode).toBe(403);
    expect(hinted.code).toBe("AI_TENANT_NOT_AUTHORIZED");
    expect(hinted.message).toBe(`AI is not enabled for your organization yet. ${ai.CAPTURE_STILL_WORKS}`);
    expect(ai.withCaptureHint(hinted).message).toBe(hinted.message);
    expect(ai.withCaptureHint(new AppError(403, "AI features are disabled for your organization", { code: "AI_DISABLED" })).message).toBe("AI features are disabled for your organization");
  });
});
