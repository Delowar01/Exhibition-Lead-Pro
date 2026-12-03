import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractJson, redactError, categorizeError, isFallbackEligible } from "../src/ai/runner.js";

// The ai_invocations ledger is the usage-analytics source: it must never hold prompt or
// response content, and it is append-only. Two guards, no provider, no database.

const here = path.dirname(fileURLToPath(import.meta.url));

function failureOf(text: string): Error {
  try {
    extractJson(text);
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected extractJson to throw");
}

describe("extractJson — an unusable answer never puts its own text into the error", () => {
  // Synthetic card values; each answer contains a {...} span that is not valid JSON, so
  // the second parse runs and fails (the path that used to rethrow the engine's message).
  const answers = [
    '{"firstName": "Jane", "lastName": Doe-Synthetic, "mobile": "+15550100"}',
    'Here is the card: {"firstName": "Jane" "lastName": "Doe-Synthetic"}',
    '{"answer": "Call Jane Doe-Synthetic on +15550100",}',
    '{"email": "jane.doe-synthetic@example.test", "mobile": +1 555 0100}',
  ];

  for (const answer of answers) {
    it(`fixed message for ${JSON.stringify(answer.slice(0, 32))}…`, () => {
      const err = failureOf(answer);
      expect(err.message).toBe("AI response was not valid JSON");
      const stored = redactError(err);
      for (const fragment of ["Jane", "Doe", "Synthetic", "5550100", "example.test"]) {
        expect(stored).not.toContain(fragment);
      }
      // Classification is unchanged: an unusable answer, final (never sent to the other provider).
      expect(categorizeError(err)).toBe("invalid_response");
      expect(isFallbackEligible(err)).toBe(false);
    });
  }

  it("still reads a valid object, bare or wrapped in prose", () => {
    expect(extractJson('{"score": 75}')).toEqual({ score: 75 });
    expect(extractJson('Sure — {"score": 75, "temperature": "warm"} as requested')).toEqual({ score: 75, temperature: "warm" });
    expect(extractJson("null")).toBeNull();
  });

  it("an answer without any object keeps the same fixed message", () => {
    expect(failureOf("I cannot read this card.").message).toBe("AI response was not valid JSON");
  });
});

describe("verify-ocr-live.ts — the opt-in live script keeps the ledger append-only", () => {
  const script = fs.readFileSync(path.join(here, "..", "scripts", "verify-ocr-live.ts"), "utf8");

  it("never deletes ai_invocations rows (billed calls stay in the platform's month spend)", () => {
    expect(script).not.toMatch(/\.delete\(\s*aiInvocationsTable\s*\)/);
  });

  it("still reads the ledger for its report and still cleans up its throwaway tenant", () => {
    expect(script).toMatch(/\.from\(aiInvocationsTable\)/);
    expect(script).toMatch(/\.delete\(\s*companiesTable\s*\)/);
  });
});
