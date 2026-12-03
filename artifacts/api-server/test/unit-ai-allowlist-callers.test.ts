// Restricted acceptance mode — two callers of the AI layer, without a live API or a
// database: what GET /ai/health tells a company that is not on the AI allow-list, and
// what the Sales Copilot does when its AI call is refused for that reason.
import { describe, it, expect, vi, beforeEach } from "vitest";

const settings = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));
vi.mock("../src/repositories/platform-settings.repository.js", () => ({
  readSetting: vi.fn(async (key: string) => ({ available: true, row: settings.rows.has(key) ? { key, value: settings.rows.get(key), version: 2, updatedAt: new Date(), updatedBy: 1 } : null })),
  writeSetting: vi.fn(),
  userNames: vi.fn(async () => new Map()),
  companyNames: vi.fn(async () => new Map()),
  monthUsageByProvider: vi.fn(async () => []),
  monthSpendOfProvider: vi.fn(async () => 0),
  activePlatformOwnerIds: vi.fn(async () => []),
  platformAlertSent: vi.fn(async () => false),
  isUndefinedTable: vi.fn(() => false),
}));
vi.mock("../src/services/notifications.service.js", () => ({ createNotification: vi.fn(async () => undefined) }));
// Tenant AI settings at their defaults; 24 h usage empty.
vi.mock("../src/repositories/ai.repository.js", () => ({
  getSettingsByCompany: vi.fn(async () => undefined),
  usageTotals: vi.fn(async () => ({ requests: 0, errors: 0, avgLatencyMs: 0 })),
}));
vi.mock("../src/repositories/subscriptions.repository.js", () => ({ findByCompanyId: vi.fn(async () => null), findPlanVersionById: vi.fn(async () => null) }));
// Both providers look ready (a test model on each), so only the restriction decides.
vi.mock("../src/ai/providers/index.js", () => {
  const fake = (name: string) => ({ name, isConfigured: () => true, generate: async () => { throw new Error("no provider is callable in this test"); } });
  return {
    getProvider: (name: string) => fake(name),
    providerFor: (name: string) => fake(name),
    stubRegistered: () => false,
    isRealProvider: (n: unknown) => n === "anthropic" || n === "gemini",
    availableProviders: () => ["gemini", "anthropic"],
    REAL_PROVIDERS: ["anthropic", "gemini"],
  };
});

// The Copilot: a business card of company 202 (the db read of the card is faked); the AI
// generator is refused the way the execution seam refuses it; draft storage is counted.
const SCAN = { id: 55, companyId: 202, extractedData: JSON.stringify({ firstName: "Synthetic", lastName: "Card" }) };
vi.mock("@workspace/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@workspace/db")>();
  const chain = { from: () => chain, where: () => chain, limit: async () => [SCAN] };
  return { ...real, db: { select: () => chain } };
});
const copilotRepo = vi.hoisted(() => ({ upsertOutput: vi.fn(async (row: unknown) => row), findForCompanyEntityOutput: vi.fn(async () => undefined) }));
vi.mock("../src/repositories/ai_copilot_outputs.repository.js", () => copilotRepo);
const generator = vi.hoisted(() => ({ composeEmail: vi.fn() }));
vi.mock("../src/lib/ai.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/ai.js")>();
  return { ...real, composeEmail: generator.composeEmail };
});

import { AppError } from "../src/middlewares/errorHandler.js";
import * as platformAi from "../src/services/platform-ai.service.js";
import { getHealth } from "../src/services/ai.service.js";
import { generateOutput } from "../src/services/ai-copilot.service.js";
import type { AuthUser } from "../src/middlewares/requireAuth.js";

const user = (companyId: number): AuthUser => ({ id: 9, companyId, role: "primary_admin", accessibleCompanies: [companyId], permissions: {} }) as unknown as AuthUser;
const restrictTo = (ids: number[]) => {
  settings.rows.set("ai_acceptance_restriction", { acceptanceRestricted: true, allowedCompanyIds: ids });
  platformAi.invalidatePolicyCache();
};

beforeEach(() => {
  vi.clearAllMocks();
  settings.rows.clear();
  settings.rows.set("ai_providers", {
    primary: "anthropic",
    fallbackEnabled: true,
    alertThresholdPct: 80,
    providers: { anthropic: { enabled: true, model: "stub-model", monthlyLimitMicroUsd: null }, gemini: { enabled: true, model: "stub-model", monthlyLimitMicroUsd: null } },
    tenantOverrides: [],
  });
  platformAi.invalidatePolicyCache();
  platformAi.resetRefusalLog();
});

describe("GET /ai/health for a company that is not on the allow-list", () => {
  it("says 'not_authorized' and shows no provider, model or pricing detail", async () => {
    restrictTo([101]);
    const h = await getHealth(user(202));
    expect(h).toMatchObject({ provider: null, model: null, configured: false, status: "not_authorized", pricingAvailable: false });
  });

  it("the listed company — and every company while the mode is off — is reported as before", async () => {
    restrictTo([101]);
    expect(await getHealth(user(101))).toMatchObject({ provider: "anthropic", model: "stub-model", configured: true, status: "ok" });
    settings.rows.delete("ai_acceptance_restriction");
    platformAi.invalidatePolicyCache();
    expect(await getHealth(user(202))).toMatchObject({ provider: "anthropic", configured: true, status: "ok" });
  });
});

describe("the Sales Copilot when its AI call is refused for the company", () => {
  it("answers 403 AI_TENANT_NOT_AUTHORIZED and stores no 'unavailable' draft", async () => {
    generator.composeEmail.mockRejectedValue(new AppError(403, platformAi.AI_TENANT_NOT_AUTHORIZED_MESSAGE, { code: platformAi.AI_TENANT_NOT_AUTHORIZED }));
    const err = await generateOutput(user(202), "business_card", SCAN.id, "email").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("AI_TENANT_NOT_AUTHORIZED");
    expect(copilotRepo.upsertOutput).not.toHaveBeenCalled();
  });

  it("(other refusals keep their existing soft-degrade: an 'unavailable' draft is stored)", async () => {
    generator.composeEmail.mockRejectedValue(new AppError(403, "AI features are disabled for your organization", { code: "AI_DISABLED" }));
    await generateOutput(user(202), "business_card", SCAN.id, "email");
    expect(copilotRepo.upsertOutput).toHaveBeenCalledTimes(1);
    expect((copilotRepo.upsertOutput.mock.calls[0][0] as { content: Record<string, unknown> }).content).toMatchObject({ unavailable: true });
  });
});
