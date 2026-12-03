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
import type { AccessDraft } from "@/lib/ai-providers";

// Platform Owner → Settings → AI Providers → "Restricted acceptance mode": the switch, the
// allow-list and what the card says about who may use AI. Rendered to static markup.

function draft(over: Partial<AccessDraft> = {}): AccessDraft {
  return { acceptanceRestricted: false, allowed: [], ...over };
}

interface State {
  disabled?: boolean;
  dirty?: boolean;
  saving?: boolean;
  stale?: boolean;
  damaged?: boolean;
}
const noop = () => undefined;
const html = (d: AccessDraft, st: State = {}) =>
  renderToStaticMarkup(
    <AccessCard
      draft={d}
      disabled={st.disabled ?? false}
      dirty={st.dirty ?? false}
      saving={st.saving ?? false}
      stale={st.stale ?? false}
      damaged={st.damaged ?? false}
      onChange={noop}
      onSave={noop}
      onDiscard={noop}
      onReload={noop}
    />,
  );
/** The HTML `disabled` attribute itself (class names such as "disabled:opacity-50" do not count). */
const DISABLED = /\sdisabled=""/;

function button(markup: string, testId: string): string {
  const m = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(markup);
  expect(m, testId).not.toBeNull();
  return m![0];
}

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
    expect(/<button[^>]*data-testid="ai-access-add"[^>]*>/.exec(out)![0]).toMatch(DISABLED);
  });

  it("on with an empty list: AI is closed to every company, and the card says what keeps working", () => {
    const out = html(draft({ acceptanceRestricted: true, allowed: [] }));
    expect(out).toContain("AI is closed to every company");
    expect(out).toContain("Manual, QR and NFC capture keep working");
  });

  it("is saved on its own: Save is offered only for an unsaved change, never over someone else's newer restriction", () => {
    const saved = html(draft());
    expect(saved).toContain("The restriction is saved.");
    expect((button(saved, "ai-access-save"))).toMatch(DISABLED);
    const edited = html(draft({ acceptanceRestricted: true }), { dirty: true });
    expect(edited).toContain("The restriction has unsaved changes.");
    expect((button(edited, "ai-access-save"))).not.toMatch(DISABLED);
    expect(edited).toContain("Save restriction");
    const stale = html(draft({ acceptanceRestricted: true }), { dirty: true, stale: true });
    expect(stale).toContain('data-testid="ai-access-stale"');
    expect((button(stale, "ai-access-save"))).toMatch(DISABLED);
  });

  it("a damaged stored restriction is announced: AI is closed until it is saved again", () => {
    const out = html(draft({ acceptanceRestricted: true }), { damaged: true, dirty: true });
    expect(out).toContain('data-testid="ai-access-damaged"');
    expect(out).toContain("AI is closed for every company");
  });

  it("while saving (or read-only storage) every control is disabled", () => {
    const out = html(draft({ acceptanceRestricted: true, allowed: [{ companyId: 41, companyName: "Synthetic Acceptance Co" }] }), { disabled: true });
    expect(switchOf(out)).toMatch(DISABLED);
    expect(/<input[^>]*id="ai-access-search"[^>]*>/.exec(out)![0]).toMatch(DISABLED);
    expect(/<button[^>]*aria-label="Remove Synthetic Acceptance Co from the allow-list"[^>]*>/.exec(out)![0]).toMatch(DISABLED);
  });

  it("never offers a field for a key", () => {
    const out = html(draft({ acceptanceRestricted: true, allowed: [{ companyId: 41, companyName: "Synthetic Acceptance Co" }] }));
    expect(out).not.toMatch(/type="password"|api[ _-]?key|secret|token/i);
  });
});
