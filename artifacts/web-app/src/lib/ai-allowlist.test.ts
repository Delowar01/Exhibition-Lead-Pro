import { describe, expect, it } from "vitest";
import { ApiError, type PlatformAiProviders } from "@workspace/api-client-react";
import { accessSummary, describeSaveFailure, draftFromStatus, draftToPolicy, isDirty } from "./ai-providers";
import { AI_NOT_ENABLED_DESCRIPTION, aiErrorToastVariant, describeAiError } from "./ai-errors";

// Restricted acceptance mode on the web: the Platform Owner's allow-list on the AI
// Providers page (form ⇄ policy document), and what a user of a company that is not on
// the list is told when an AI request is refused (403 AI_TENANT_NOT_AUTHORIZED).

function status(policy: Partial<PlatformAiProviders["policy"]> = {}): PlatformAiProviders {
  return {
    policy: {
      primary: "gemini",
      fallbackEnabled: false,
      alertThresholdPct: 50,
      providers: {
        anthropic: { enabled: false, model: "claude-haiku-5-5", monthlyLimitMicroUsd: 3_000_000 },
        gemini: { enabled: true, model: "gemini-2.5-flash", monthlyLimitMicroUsd: 1_000_000 },
      },
      tenantOverrides: [],
      acceptanceRestricted: true,
      allowedCompanies: [
        { companyId: 41, companyName: "Synthetic Acceptance Co" },
        { companyId: 42, companyName: null },
      ],
      ...policy,
    },
    version: 7,
    persisted: true,
    storage: "ok",
    updatedAt: "2026-12-01T10:00:00.000Z",
    updatedByName: "Platform Owner",
    simulationAvailable: false,
    providers: [],
    effective: { provider: "gemini", model: "gemini-2.5-flash", fallbackProvider: null, fallbackModel: null, unavailable: null, notes: [] },
    period: { from: "2026-12-01T00:00:00.000Z", resetAt: "2027-01-01T00:00:00.000Z" },
    pricingVersion: "v2-2026-11-claude-gemini",
  };
}

const apiError = (status: number, body: Record<string, unknown>) => new ApiError(new Response(null, { status }), body, { method: "POST", url: "/api/scans" });

describe("the allow-list on the AI Providers page", () => {
  it("the form is filled from the saved policy, and a save sends the mode and the ids — names are only for reading", () => {
    const s = status();
    const draft = draftFromStatus(s);
    expect(draft.acceptanceRestricted).toBe(true);
    expect(draft.allowed).toEqual([
      { companyId: 41, companyName: "Synthetic Acceptance Co" },
      { companyId: 42, companyName: null },
    ]);
    const next = draftToPolicy(draft);
    expect(next.ok).toBe(true);
    if (next.ok) {
      expect(next.policy.acceptanceRestricted).toBe(true);
      expect(next.policy.allowedCompanyIds).toEqual([41, 42]);
      expect(JSON.stringify(next.policy)).not.toContain("Synthetic Acceptance Co");
    }
    expect(isDirty(draft, s)).toBe(false);
  });

  it("turning the mode off or on, adding or removing a company is a change; the same list is not", () => {
    const s = status();
    const base = draftFromStatus(s);
    expect(isDirty({ ...base, acceptanceRestricted: false }, s)).toBe(true);
    expect(isDirty({ ...base, allowed: base.allowed.slice(0, 1) }, s)).toBe(true);
    expect(isDirty({ ...base, allowed: [...base.allowed, { companyId: 43, companyName: "Another" }] }, s)).toBe(true);
    expect(isDirty({ ...base, allowed: base.allowed.map((c) => ({ ...c, companyName: "renamed" })) }, s)).toBe(false);
    const off = status({ acceptanceRestricted: false, allowedCompanies: [] });
    expect(isDirty({ ...draftFromStatus(off), acceptanceRestricted: true }, off)).toBe(true);
  });

  it("says who may use AI: everyone, only the listed companies, or nobody", () => {
    expect(accessSummary({ acceptanceRestricted: false, allowedCount: 3 })).toMatchObject({ tone: "neutral", title: "Every company may use AI" });
    expect(accessSummary({ acceptanceRestricted: true, allowedCount: 1 })).toMatchObject({ tone: "info", title: "AI serves only 1 company" });
    expect(accessSummary({ acceptanceRestricted: true, allowedCount: 2 }).title).toBe("AI serves only 2 companies");
    const closed = accessSummary({ acceptanceRestricted: true, allowedCount: 0 });
    expect(closed).toMatchObject({ tone: "warning", title: "AI is closed to every company" });
    for (const n of [0, 1]) expect(accessSummary({ acceptanceRestricted: true, allowedCount: n }).detail).toMatch(/Manual, QR and NFC capture keep working|manual, QR and NFC capture keep working/);
  });

  it("a refused save of the list is shown as the server words it (unknown company, duplicate) or asks for confirmation", () => {
    const unknown = describeSaveFailure(
      new ApiError(new Response(null, { status: 400 }), { error: "Company 9 does not exist.", code: "AI_POLICY_INVALID", context: { issues: [{ field: "allowedCompanyIds.0", code: "POLICY_ALLOWED_COMPANY_UNKNOWN" }] } }, { method: "PUT", url: "/api/platform/ai/providers" }),
    );
    expect(unknown).toEqual({ kind: "invalid", message: "Company 9 does not exist." });
    const confirm = describeSaveFailure(
      new ApiError(
        new Response(null, { status: 409 }),
        { error: "This change affects AI availability and must be confirmed.", code: "AI_POLICY_CONFIRMATION_REQUIRED", context: { warnings: ["Restricted acceptance mode will be lifted: every company will be able to use AI, and the enabled providers will serve and bill their requests."], disablesAllAi: false } },
        { method: "PUT", url: "/api/platform/ai/providers" },
      ),
    );
    expect(confirm.kind).toBe("confirm");
    if (confirm.kind === "confirm") expect(confirm.warnings[0]).toMatch(/will be lifted/);
  });
});

describe("a user of a company that is not on the list", () => {
  it("is told, calmly, that AI is not enabled for the organization yet — not 'not allowed', not an error to retry", () => {
    const info = describeAiError(apiError(403, { error: "AI is not enabled for your organization yet. You can still add contacts manually, by QR code or by NFC.", code: "AI_TENANT_NOT_AUTHORIZED" }), "Scan failed");
    expect(info).toEqual({ title: "AI is not enabled yet", description: AI_NOT_ENABLED_DESCRIPTION, retryable: false, notice: true });
    expect(info.description).toMatch(/add contacts manually/);
    expect(info.title).not.toMatch(/not allowed|error|failed/i);
    expect(aiErrorToastVariant(info)).toBe("default");
  });

  it("other refusals keep their existing wording and their error style", () => {
    const disabled = describeAiError(apiError(403, { error: "AI features are disabled for your organization", code: "AI_DISABLED" }));
    expect(disabled.title).toBe("Not allowed");
    expect(disabled.notice).toBeUndefined();
    expect(aiErrorToastVariant(disabled)).toBe("destructive");
    const budget = describeAiError(apiError(429, { error: "x", code: "AI_BUDGET_EXCEEDED" }));
    expect(budget.title).toBe("Monthly AI budget reached");
    expect(aiErrorToastVariant(budget)).toBe("destructive");
  });
});
