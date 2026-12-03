// Restricted acceptance mode — the platform serves AI only to an allow-list of companies
// for now. A company that is not on it receives 403 AI_TENANT_NOT_AUTHORIZED on any AI
// request, and GET /ai/health reports status "not_authorized". The app must say so calmly,
// in English and Arabic, never as a permission or session problem, and keep QR, NFC and
// manual capture available.
import { describe, expect, it } from "vitest";

import { assistantCanRetry, assistantFailureKey, classifyApiFailure, classifyHttpFailure, isAiWideFailure, mayShowServerMessage, scanFailureKey, worthKeepingForLater } from "./api-failure";
import { aiReadinessFromHealth, aiReadinessNoticeKey, aiReadinessTitleKey } from "./ai-readiness";
import { canRetrySend, classifySendError, sendErrorMessageKey } from "./assistant-error";
import ar from "./i18n/locales/ar.json";
import en from "./i18n/locales/en.json";
import { isAccountWideRefusal } from "./offline-queue-model";
import { classifySyncFailure, syncProblemKey } from "./offline-sync";
import { describeScanError, describeScanFailure, scanActionFailureKey } from "./scan-error";

const lookup = (obj: unknown, path: string) => path.split(".").reduce<unknown>((acc, part) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[part] : undefined), obj);
const text = (key: string) => ({ en: lookup(en, key) as string, ar: lookup(ar, key) as string });
const BODY = { error: "AI is not enabled for your organization yet. You can still add contacts manually, by QR code or by NFC.", code: "AI_TENANT_NOT_AUTHORIZED" };
const ARABIC = /[؀-ۿ]/;

describe("the refusal is classified once, the same on every screen", () => {
  it("403 AI_TENANT_NOT_AUTHORIZED is its own kind — not 'permission', not 'session expired', not 'AI disabled'", () => {
    const f = classifyHttpFailure(403, BODY);
    expect(f.kind).toBe("ai_not_authorized");
    expect(f.code).toBe("AI_TENANT_NOT_AUTHORIZED");
    expect(classifyApiFailure({ status: 403, data: BODY }).kind).toBe("ai_not_authorized");
    // Without the code, a 403 stays a permission problem (nothing else changes).
    expect(classifyHttpFailure(403, { error: "Forbidden" }).kind).toBe("permission");
  });

  it("AI is unavailable for every card (retaking the photo cannot help); the photo is not queued for later", () => {
    expect(isAiWideFailure("ai_not_authorized")).toBe(true);
    expect(worthKeepingForLater("ai_not_authorized")).toBe(false);
    // The app's own localized sentence is shown, not the server's English one.
    expect(mayShowServerMessage("ai_not_authorized")).toBe(false);
  });
});

describe("card capture (camera, batch, scan review)", () => {
  it("maps to its own message that keeps QR, NFC and manual capture in view — in English and Arabic", () => {
    const d = describeScanError(403, BODY);
    expect(d).toEqual({ key: "capture.errAiNotAuthorized", serverMessage: null, kind: "ai_not_authorized" });
    expect(describeScanFailure({ status: 403, data: BODY }).key).toBe("capture.errAiNotAuthorized");
    expect(scanFailureKey("ai_not_authorized")).toBe("capture.errAiNotAuthorized");
    // Reprocess / replace image / re-score on an existing scan say the same.
    expect(scanActionFailureKey({ status: 403, data: BODY }, "capture.reprocessFailed")).toBe("capture.errAiNotAuthorized");
    const t = text("capture.errAiNotAuthorized");
    expect(t.en).toMatch(/not enabled for your organization yet/);
    expect(t.en).toMatch(/manually/);
    expect(t.en).toMatch(/QR/);
    expect(t.en).toMatch(/NFC/);
    expect(t.ar).toMatch(ARABIC);
    expect(t.ar).toMatch(/QR/);
    expect(t.ar).toMatch(/NFC/);
  });

  it("is calm: no alarm words, no provider, model, code or status number in either language", () => {
    for (const key of ["capture.errAiNotAuthorized", "capture.aiNotAuthorizedTitle", "capture.aiNotAuthorizedBody", "assistant.sendFailedNotAuthorized", "sync.problem.aiNotAuthorized"]) {
      const t = text(key);
      expect(typeof t.en, `en ${key}`).toBe("string");
      expect(typeof t.ar, `ar ${key}`).toBe("string");
      for (const s of [t.en, t.ar]) {
        expect(s, key).not.toMatch(/anthropic|claude|gemini|google|AI_TENANT|allow-?list|\b4\d\d\b|error|denied|forbidden|not allowed|blocked/i);
      }
      expect(t.ar, key).toMatch(ARABIC);
    }
  });
});

describe("the pre-scan notice from GET /ai/health", () => {
  it("status not_authorized shows the 'not enabled yet' notice (it wins over configured=false)", () => {
    const state = aiReadinessFromHealth({ provider: "gemini", model: "gemini-2.5-flash", configured: false, status: "not_authorized" });
    expect(state).toBe("not_authorized");
    expect(aiReadinessNoticeKey(state)).toBe("capture.aiNotAuthorizedBody");
    expect(aiReadinessTitleKey(state)).toBe("capture.aiNotAuthorizedTitle");
    expect(text("capture.aiNotAuthorizedBody").en).toMatch(/QR, NFC and manual entry/);
    // The other states are unchanged.
    expect(aiReadinessFromHealth({ configured: false, status: "unconfigured" })).toBe("unconfigured");
    expect(aiReadinessTitleKey("unconfigured")).toBe("capture.aiNotConfiguredTitle");
    expect(aiReadinessFromHealth({ configured: true, status: "ok" })).toBe("ready");
    expect(aiReadinessNoticeKey("ready")).toBeNull();
    expect(aiReadinessTitleKey("unknown")).toBeNull();
  });
});

describe("the AI Assistant and the offline sync", () => {
  it("the Assistant shows its own sentence and does not offer Retry (it cannot help until AI is enabled)", () => {
    const kind = classifySendError({ status: 403, data: BODY });
    expect(kind).toBe("ai_not_authorized");
    expect(sendErrorMessageKey(kind)).toBe("assistant.sendFailedNotAuthorized");
    expect(assistantFailureKey("ai_not_authorized")).toBe("assistant.sendFailedNotAuthorized");
    expect(canRetrySend(kind)).toBe(false);
    expect(assistantCanRetry("ai_not_authorized")).toBe(false);
  });

  it("a queued capture that meets the refusal is not re-sent by itself: failed, not retryable, an account-wide refusal one \"Sync now\" retries", () => {
    const decision = classifySyncFailure({ status: 403, data: BODY }, { kind: "scan" } as Parameters<typeof classifySyncFailure>[1]);
    expect(decision).toEqual({ action: "fail", kind: "ai_not_authorized", retryable: false });
    expect(isAccountWideRefusal("ai_not_authorized")).toBe(true);
    expect(syncProblemKey("ai_not_authorized")).toBe("sync.problem.aiNotAuthorized");
    expect(text("sync.problem.aiNotAuthorized").en).toMatch(/stays on this device/);
    expect(text("sync.problem.aiNotAuthorized").en).toMatch(/Sync now/);
    expect(text("sync.problem.aiNotAuthorized").ar).toMatch(/مزامنة الآن/);
  });
});
