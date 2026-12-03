// Restricted acceptance mode — the Platform Owner's AI allow-list of companies.
//
// Two layers, no live API, no database, no provider:
//
//   • the policy rule (src/ai/policy.ts): defaults, strict validation of a save, the
//     tolerant read of a stored document (which may only ever NARROW who AI serves), the
//     "kept when left out" rule, and the confirmation every change of the mode or the
//     list needs;
//   • the execution seam (src/lib/ai.ts) with the real platform AI service in front of a
//     fake settings repository: a company that is not on the list is refused with
//     403 AI_TENANT_NOT_AUTHORIZED BEFORE the rate limiter, the tenant gates, the
//     duplicate cache, the spending limit, the budget reservation, the provider and its
//     fallback — and nothing is written to the ledger. The provider registry is a fake
//     whose calls are counted; nothing can reach a real provider.
import { describe, it, expect, vi, beforeEach } from "vitest";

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
  MAX_ALLOWED_COMPANIES,
  availabilityImpact,
  defaultPolicy,
  parseStoredPolicy,
  tenantAuthorized,
  validatePolicy,
  type PlatformAiPolicy,
} from "../src/ai/policy.js";

const catalog = platformAi.catalog;
const ACTOR = { userId: 1, userName: "owner@example.test", ipAddress: null };
const ALLOWED = 101;
const OTHER = 202;

/** A complete client policy: Claude primary, Gemini fallback, both on real (priced) models. */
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

function stored(over: Partial<PlatformAiPolicy> = {}): PlatformAiPolicy {
  return { ...defaultPolicy(catalog), ...over };
}

function useStoredPolicy(value: Record<string, unknown> | null, version = 3): void {
  repo.readSetting.mockResolvedValue(value === null ? { available: true, row: null } : { available: true, row: { key: "ai_providers", value, version, updatedAt: new Date(), updatedBy: 1 } });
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
  repo.companyNames.mockImplementation(async (ids: number[]) => new Map<number, string>(ids.filter((id) => id < 1000).map((id) => [id, `Synthetic ${id}`])));
  providers.generate.mockImplementation(async (name: string, req: { model: string }) => okAnswer(name, req));
  platformAi.invalidatePolicyCache();
  platformAi.resetPlatformSpendCache();
});

// ═════════════════════════════════════════════════════════════════════════════════════════

describe("the rule", () => {
  it("is off while nothing has been saved: every company — and a system call — may use AI", () => {
    const d = defaultPolicy(catalog);
    expect(d.acceptanceRestricted).toBe(false);
    expect(d.allowedCompanyIds).toEqual([]);
    expect(tenantAuthorized(d, OTHER)).toBe(true);
    expect(tenantAuthorized(d, null)).toBe(true);
  });

  it("while on: only a listed company; never an unlisted one, never a call without a company; an empty list refuses everyone", () => {
    const on = stored({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    expect(tenantAuthorized(on, ALLOWED)).toBe(true);
    expect(tenantAuthorized(on, OTHER)).toBe(false);
    expect(tenantAuthorized(on, null)).toBe(false);
    expect(tenantAuthorized(on, undefined)).toBe(false);
    expect(tenantAuthorized(stored({ acceptanceRestricted: true, allowedCompanyIds: [] }), ALLOWED)).toBe(false);
    // The list is ignored while the mode is off.
    expect(tenantAuthorized(stored({ acceptanceRestricted: false, allowedCompanyIds: [ALLOWED] }), OTHER)).toBe(true);
  });
});

describe("a stored document is read so that damage can only narrow who AI serves", () => {
  it("a document saved before the mode existed is unrestricted (backward compatible)", () => {
    const p = parseStoredPolicy({ primary: "gemini", fallbackEnabled: false }, catalog);
    expect(p.acceptanceRestricted).toBe(false);
    expect(p.allowedCompanyIds).toEqual([]);
  });

  it("a flag that is present but not a boolean means ON (fail closed), and junk list entries are dropped, not guessed", () => {
    for (const flag of ["false", 0, null, "yes", {}]) {
      expect(parseStoredPolicy({ acceptanceRestricted: flag }, catalog).acceptanceRestricted, JSON.stringify(flag)).toBe(true);
    }
    expect(parseStoredPolicy({ acceptanceRestricted: false }, catalog).acceptanceRestricted).toBe(false);
    const p = parseStoredPolicy({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, "202", 0, -1, 3.5, ALLOWED, null, 7] }, catalog);
    expect(p.acceptanceRestricted).toBe(true);
    expect(p.allowedCompanyIds).toEqual([ALLOWED, 7]);
    // Not a list: nobody is listed.
    expect(parseStoredPolicy({ acceptanceRestricted: true, allowedCompanyIds: { 0: ALLOWED } }, catalog).allowedCompanyIds).toEqual([]);
    // Bounded.
    const many = Array.from({ length: MAX_ALLOWED_COMPANIES + 50 }, (_, i) => i + 1);
    expect(parseStoredPolicy({ acceptanceRestricted: true, allowedCompanyIds: many }, catalog).allowedCompanyIds).toHaveLength(MAX_ALLOWED_COMPANIES);
  });
});

describe("a save is validated strictly; the two fields may be left out and are then kept", () => {
  it("accepts the mode and a list of company ids", () => {
    const r = validatePolicy(clientPolicy({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 7] }), catalog);
    expect(r.ok && r.value.acceptanceRestricted).toBe(true);
    expect(r.ok && r.value.allowedCompanyIds).toEqual([ALLOWED, 7]);
  });

  it("left out = kept as stored: a client that does not know the mode can never lift it", () => {
    const keep = { acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] };
    const r = validatePolicy(clientPolicy(), catalog, keep);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.acceptanceRestricted).toBe(true);
      expect(r.value.allowedCompanyIds).toEqual([ALLOWED]);
      expect(r.value.allowedCompanyIds).not.toBe(keep.allowedCompanyIds); // a copy
    }
    // Lifting it is explicit.
    const lifted = validatePolicy(clientPolicy({ acceptanceRestricted: false }), catalog, keep);
    expect(lifted.ok && lifted.value.acceptanceRestricted).toBe(false);
    expect(lifted.ok && lifted.value.allowedCompanyIds).toEqual([ALLOWED]);
  });

  it("refuses a wrong type, a list that is not a list, a bad id, a duplicate and an oversized list — naming the field", () => {
    const issues = (over: Record<string, unknown>) => {
      const r = validatePolicy(clientPolicy(over), catalog);
      return r.ok ? [] : r.issues.map((i) => `${i.field}:${i.code}`);
    };
    expect(issues({ acceptanceRestricted: "true" })).toEqual(["acceptanceRestricted:POLICY_RESTRICTION_INVALID"]);
    expect(issues({ acceptanceRestricted: null })).toEqual(["acceptanceRestricted:POLICY_RESTRICTION_INVALID"]);
    expect(issues({ allowedCompanyIds: ALLOWED })).toEqual(["allowedCompanyIds:POLICY_ALLOWED_COMPANIES_INVALID"]);
    expect(issues({ allowedCompanyIds: [ALLOWED, "7", 0, 1.5] })).toEqual([
      "allowedCompanyIds.1:POLICY_ALLOWED_COMPANY_INVALID",
      "allowedCompanyIds.2:POLICY_ALLOWED_COMPANY_INVALID",
      "allowedCompanyIds.3:POLICY_ALLOWED_COMPANY_INVALID",
    ]);
    expect(issues({ allowedCompanyIds: [ALLOWED, 7, ALLOWED] })).toEqual(["allowedCompanyIds.2:POLICY_ALLOWED_COMPANY_DUPLICATE"]);
    expect(issues({ allowedCompanyIds: Array.from({ length: MAX_ALLOWED_COMPANIES + 1 }, (_, i) => i + 1) })).toEqual(["allowedCompanyIds:POLICY_ALLOWED_COMPANIES_TOO_MANY"]);
    expect(issues({ allowedCompanyNames: ["x"] })).toEqual(["allowedCompanyNames:POLICY_UNKNOWN_FIELD"]);
  });
});

describe("every change of the mode or the list needs a confirmation that says what it does", () => {
  const usable = () => true;
  const off = stored();
  const on = (ids: number[]) => stored({ acceptanceRestricted: true, allowedCompanyIds: ids });

  it("turning it on (with a list, and with an empty list — which takes AI down for everyone)", () => {
    const withList = availabilityImpact(off, on([ALLOWED]), usable);
    expect(withList.warnings.join(" ")).toMatch(/Restricted acceptance mode will be on: AI serves only the 1 company on the allow-list/);
    expect(withList.disablesAllAi).toBe(false);
    const empty = availabilityImpact(off, on([]), usable);
    expect(empty.warnings.join(" ")).toMatch(/empty allow-list: every AI request of every company is refused/);
    expect(empty.disablesAllAi).toBe(true);
    // Before any key exists nothing was being served: no "turn AI off" alarm, the warning still applies.
    const noKey = availabilityImpact(off, on([]), () => false);
    expect(noKey.disablesAllAi).toBe(false);
    expect(noKey.warnings.join(" ")).toMatch(/empty allow-list/);
  });

  it("lifting it, adding and removing companies — and nothing for an unrelated change", () => {
    expect(availabilityImpact(on([ALLOWED]), off, usable).warnings.join(" ")).toMatch(/will be lifted: every company will be able to use AI/);
    expect(availabilityImpact(on([ALLOWED]), on([ALLOWED, 7, 8]), usable).warnings.join(" ")).toMatch(/2 companies will be added to the AI allow-list/);
    const removed = availabilityImpact(on([ALLOWED, 7]), on([ALLOWED]), usable);
    expect(removed.warnings.join(" ")).toMatch(/1 company will be removed from the AI allow-list/);
    const emptied = availabilityImpact(on([ALLOWED]), on([]), usable);
    expect(emptied.warnings.join(" ")).toMatch(/allow-list will be empty/);
    expect(emptied.disablesAllAi).toBe(true);
    expect(availabilityImpact(on([ALLOWED]), { ...on([ALLOWED]), alertThresholdPct: 90 }, usable).warnings).toEqual([]);
    // The list is ignored while the mode is off: editing it then changes nothing that matters now.
    expect(availabilityImpact(off, stored({ allowedCompanyIds: [ALLOWED] }), usable).warnings).toEqual([]);
  });

  it("no warning names a company, a list entry or a provider key", () => {
    const all = [availabilityImpact(off, on([ALLOWED, 7]), usable), availabilityImpact(on([ALLOWED]), on([7]), usable), availabilityImpact(on([ALLOWED]), off, usable)].flatMap((i) => i.warnings).join(" ");
    expect(all).not.toMatch(new RegExp(`\\b(${ALLOWED}|7)\\b`));
  });
});

describe("the save: confirmation, existing companies, kept fields, audit", () => {
  beforeEach(() => {
    repo.writeSetting.mockImplementation(async (p: { value: Record<string, unknown> }) => ({ status: "ok", row: { key: "ai_providers", value: p.value, version: 4, updatedAt: new Date(), updatedBy: 1 } }));
  });

  it("turning the mode on is held back until confirmed, then stored with its audit row", async () => {
    useStoredPolicy({ ...clientPolicy() });
    const held = await rejection(platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] }), expectedVersion: 3 }));
    expect(held.statusCode).toBe(409);
    expect(held.code).toBe("AI_POLICY_CONFIRMATION_REQUIRED");
    expect(repo.writeSetting).not.toHaveBeenCalled();

    await platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] }), expectedVersion: 3, confirm: true });
    const written = repo.writeSetting.mock.calls[0][0] as { value: Record<string, unknown>; audit: { action: string; metadata: Record<string, unknown> } };
    expect(written.value).toMatchObject({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    expect(written.audit.action).toBe("platform.ai_providers.update");
    expect(written.audit.metadata.changed).toEqual(["acceptanceRestricted", "allowedCompanyIds"]);
    expect(written.audit.metadata.confirmed).toBe(true);
    expect((written.audit.metadata.before as Record<string, unknown>).acceptanceRestricted).toBe(false);
  });

  it("a company added to the list must exist; one listed before and since deleted is dropped instead of blocking the save", async () => {
    useStoredPolicy({ ...clientPolicy(), acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 5000] });
    const unknown = await rejection(platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ allowedCompanyIds: [ALLOWED, 5000, 6000] }), expectedVersion: 3, confirm: true }));
    expect(unknown.statusCode).toBe(400);
    expect((unknown.details as { issues: Array<{ field: string; code: string }> }).issues[0]).toMatchObject({ field: "allowedCompanyIds.2", code: "POLICY_ALLOWED_COMPANY_UNKNOWN" });
    expect(repo.writeSetting).not.toHaveBeenCalled();

    // 5000 was listed before and no longer exists: dropped, recorded in the audit row.
    await platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ allowedCompanyIds: [ALLOWED, 5000, 7] }), expectedVersion: 3, confirm: true });
    const written = repo.writeSetting.mock.calls[0][0] as { value: Record<string, unknown>; audit: { metadata: Record<string, unknown> } };
    expect(written.value.allowedCompanyIds).toEqual([ALLOWED, 7]);
    expect(written.value.acceptanceRestricted).toBe(true); // left out → kept
    expect(written.audit.metadata.droppedAllowedCompanies).toEqual([5000]);
  });

  it("a save that only drops a deleted company from the list needs no confirmation (it could not use AI anyway)", async () => {
    useStoredPolicy({ ...clientPolicy(), acceptanceRestricted: true, allowedCompanyIds: [ALLOWED, 5000] });
    await platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ alertThresholdPct: 90 }), expectedVersion: 3 });
    const written = repo.writeSetting.mock.calls[0][0] as { value: Record<string, unknown>; audit: { metadata: Record<string, unknown> } };
    expect(written.value.allowedCompanyIds).toEqual([ALLOWED]);
    expect(written.audit.metadata.droppedAllowedCompanies).toEqual([5000]);
    expect(written.audit.metadata.warnings).toEqual([]);
  });

  it("a save that leaves both fields out keeps the restriction as it is (no confirmation for them, nothing lifted)", async () => {
    useStoredPolicy({ ...clientPolicy(), acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    await platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ alertThresholdPct: 90 }), expectedVersion: 3 });
    const written = repo.writeSetting.mock.calls[0][0] as { value: Record<string, unknown>; audit: { metadata: Record<string, unknown> } };
    expect(written.value).toMatchObject({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED], alertThresholdPct: 90 });
    expect(written.audit.metadata.changed).toEqual(["alertThresholdPct"]);
  });

  it("a stale version is refused (409) before anything is written", async () => {
    useStoredPolicy({ ...clientPolicy() });
    const stale = await rejection(platformAi.updatePolicy(ACTOR, { policy: clientPolicy({ acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] }), expectedVersion: 2, confirm: true }));
    expect(stale.statusCode).toBe(409);
    expect(stale.code).toBe("AI_POLICY_VERSION_CONFLICT");
    expect(repo.writeSetting).not.toHaveBeenCalled();
  });

  it("the status shows the mode, the list with names, and a note — for the Platform Owner's page", async () => {
    useStoredPolicy({ ...clientPolicy(), acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
    const s = await platformAi.getStatus();
    expect(s.policy.acceptanceRestricted).toBe(true);
    expect(s.policy.allowedCompanies).toEqual([{ companyId: ALLOWED, companyName: `Synthetic ${ALLOWED}` }]);
    expect(s.effective.notes.join(" ")).toMatch(/Restricted acceptance mode is on: AI serves only the 1 company on the allow-list/);
  });
});

// ── The execution seam ──────────────────────────────────────────────────────────────────

describe("the execution seam refuses a company outside the allow-list before anything else", () => {
  const restricted = (over: Record<string, unknown> = {}) => useStoredPolicy({ ...clientPolicy(over), acceptanceRestricted: true, allowedCompanyIds: [ALLOWED] });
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
    // Same company id, allowed first: its answer is cached for the short reuse window.
    useStoredPolicy({ ...clientPolicy() });
    const ctx = { companyId: OTHER, userId: 9, entityType: "contact", entityId: 1 };
    await ai.analyzeContactIntelligence("same context", ctx);
    expect(providers.generate).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    // Now the company is not on the list: the identical request is refused, not replayed.
    restricted();
    expect((await rejection(ai.analyzeContactIntelligence("same context", { ...ctx }))).code).toBe("AI_TENANT_NOT_AUTHORIZED");
    nothingHappened();
  });

  it("unrestricted (nothing saved, or the mode lifted): every company is served exactly as before", async () => {
    // (Distinct leads, so no answer comes from the duplicate cache.)
    useStoredPolicy(null);
    await ai.scoreLead({ firstName: "Unrestricted-1" }, null, { companyId: OTHER, userId: 9 });
    await ai.scoreLead({ firstName: "Unrestricted-2" });
    useStoredPolicy({ ...clientPolicy(), acceptanceRestricted: false, allowedCompanyIds: [ALLOWED] });
    await ai.scoreLead({ firstName: "Unrestricted-3" }, null, { companyId: OTHER, userId: 9 });
    expect(providers.generate).toHaveBeenCalledTimes(3);
  });

  it("the policy cannot be read and none is known: AI fails closed (503), nothing is called", async () => {
    repo.readSetting.mockRejectedValue(new Error("synthetic database outage"));
    platformAi.invalidatePolicyCache();
    const err = await rejection(ai.scoreLead({ firstName: "S" }, null, { companyId: ALLOWED, userId: 9 }));
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe("AI_POLICY_UNREADABLE");
    nothingHappened();
  });

  it("logs the refusal once, as a WARN with safe metadata only — no list, no company name, no provider", async () => {
    restricted();
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    await rejection(ai.scoreLead({ firstName: "S" }, null, { companyId: OTHER, userId: 9 }));
    const refusals = warn.mock.calls.filter((c) => String(c[1]).includes("restricted acceptance mode"));
    expect(refusals).toHaveLength(1);
    expect(refusals[0][0]).toEqual({ feature: "lead_scoring", companyId: OTHER, code: "AI_TENANT_NOT_AUTHORIZED" });
    expect(JSON.stringify(refusals[0])).not.toMatch(new RegExp(`${ALLOWED}|Synthetic|anthropic|gemini|claude`, "i"));
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });
});

describe("what callers do with the refusal", () => {
  it("a feature that soft-degrades logs a skip (info), not an 'AI request failed' error", () => {
    const info = vi.spyOn(logger, "info");
    const error = vi.spyOn(logger, "error");
    ai.logAiError("lead-scoring", new AppError(403, platformAi.AI_TENANT_NOT_AUTHORIZED_MESSAGE, { code: platformAi.AI_TENANT_NOT_AUTHORIZED }));
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith({ context: "lead-scoring", code: "AI_TENANT_NOT_AUTHORIZED" }, expect.stringContaining("skipped"));
    ai.logAiError("lead-scoring", new Error("synthetic provider failure"));
    expect(error).toHaveBeenCalledTimes(1);
    info.mockRestore();
    error.mockRestore();
  });

  it("the capture paths add what still works; the status and the code are unchanged", () => {
    const hinted = ai.withCaptureHint(new AppError(403, platformAi.AI_TENANT_NOT_AUTHORIZED_MESSAGE, { code: platformAi.AI_TENANT_NOT_AUTHORIZED }));
    expect(hinted.statusCode).toBe(403);
    expect(hinted.code).toBe("AI_TENANT_NOT_AUTHORIZED");
    expect(hinted.message).toBe(`AI is not enabled for your organization yet. ${ai.CAPTURE_STILL_WORKS}`);
    expect(ai.withCaptureHint(hinted).message).toBe(hinted.message);
    // Other refusals keep their own message.
    expect(ai.withCaptureHint(new AppError(403, "AI features are disabled for your organization", { code: "AI_DISABLED" })).message).toBe("AI features are disabled for your organization");
  });
});
