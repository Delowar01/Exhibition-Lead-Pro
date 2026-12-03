import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The company list the picker searches comes from the existing companies API; here it is a
// fixed, synthetic answer, so the card renders without a server.
vi.mock("@workspace/api-client-react", async (importOriginal) => {
  const real = await importOriginal<typeof import("@workspace/api-client-react")>();
  return {
    ...real,
    useListCompanies: () => ({ data: { companies: [{ id: 41, name: "Synthetic Acceptance Co" }, { id: 77, name: "Synthetic Customer Ltd" }] }, isLoading: false }),
  };
});

import { AccessCard } from "./AiProvidersSettings";
import type { PolicyDraft } from "@/lib/ai-providers";

// Platform Owner → Settings → AI Providers → "Restricted acceptance mode": the switch, the
// allow-list and what the card says about who may use AI. Rendered to static markup.

function draft(over: Partial<PolicyDraft> = {}): PolicyDraft {
  return {
    primary: "gemini",
    fallbackEnabled: false,
    alertText: "50",
    providers: {
      anthropic: { enabled: false, model: "claude-haiku-5-5", limitText: "3" },
      gemini: { enabled: true, model: "gemini-2.5-flash", limitText: "1" },
    },
    overrides: [],
    acceptanceRestricted: false,
    allowed: [],
    ...over,
  };
}

const html = (d: PolicyDraft, disabled = false) => renderToStaticMarkup(<AccessCard draft={d} disabled={disabled} onChange={() => undefined} />);

function switchOf(markup: string): string {
  const m = /<button[^>]*data-testid="ai-access-restricted"[^>]*>/.exec(markup);
  expect(m, "the restricted-mode switch").not.toBeNull();
  return m![0];
}

describe("the restricted acceptance mode card", () => {
  it("off: the switch is off, every company may use AI, and the list is empty", () => {
    const out = html(draft());
    expect(switchOf(out)).toContain('role="switch"');
    expect(switchOf(out)).toContain('aria-checked="false"');
    expect(switchOf(out)).toContain('aria-label="Restricted acceptance mode"');
    expect(out).toContain("Every company may use AI");
    expect(out).toContain('data-testid="ai-access-empty"');
    // The owner is told to save it before a key is installed.
    expect(out).toContain("before a provider key is installed");
  });

  it("on with companies: lists each one (by name, or its id when the name is unknown) with a remove button", () => {
    const out = html(draft({ acceptanceRestricted: true, allowed: [{ companyId: 41, companyName: "Synthetic Acceptance Co" }, { companyId: 42, companyName: null }] }));
    expect(switchOf(out)).toContain('aria-checked="true"');
    expect(out).toContain("AI serves only 2 companies");
    expect(out).toContain('data-testid="ai-access-41"');
    expect(out).toContain("Synthetic Acceptance Co");
    expect(out).toContain('data-testid="ai-access-42"');
    expect(out).toContain("Company 42");
    expect(out).toContain('aria-label="Remove Synthetic Acceptance Co from the allow-list"');
    expect(out).toContain('aria-label="Remove company 42 from the allow-list"');
    expect(out).not.toContain('data-testid="ai-access-empty"');
    // The picker is there to add more; nothing is added until a company is chosen.
    expect(out).toContain('id="ai-access-search"');
    expect(/<button[^>]*data-testid="ai-access-add"[^>]*>/.exec(out)![0]).toContain("disabled");
  });

  it("on with an empty list: AI is closed to every company, and the card says what keeps working", () => {
    const out = html(draft({ acceptanceRestricted: true, allowed: [] }));
    expect(out).toContain("AI is closed to every company");
    expect(out).toContain("Manual, QR and NFC capture keep working");
  });

  it("while saving (or read-only storage) every control is disabled", () => {
    const out = html(draft({ acceptanceRestricted: true, allowed: [{ companyId: 41, companyName: "Synthetic Acceptance Co" }] }), true);
    expect(switchOf(out)).toContain("disabled");
    expect(/<input[^>]*id="ai-access-search"[^>]*>/.exec(out)![0]).toContain("disabled");
    expect(/<button[^>]*aria-label="Remove Synthetic Acceptance Co from the allow-list"[^>]*>/.exec(out)![0]).toContain("disabled");
  });

  it("never offers a field for a key", () => {
    const out = html(draft({ acceptanceRestricted: true, allowed: [{ companyId: 41, companyName: "Synthetic Acceptance Co" }] }));
    expect(out).not.toMatch(/type="password"|api[ _-]?key|secret|token/i);
  });
});
