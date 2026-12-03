// Every request the mobile app makes WITH a credential (the session bearer or
// the upload capability) goes only to the exact configured API origin, through
// one of the trusted-URL helpers; where the platform lets the app choose (fetch
// on web) such a request is never redirected. Source-level inventory, so a new
// authenticated request elsewhere fails this test until it is reviewed.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-file-system/legacy", () => ({}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("./auth-storage", () => ({ getCachedToken: () => "t" }));

import { classifyFileUrl } from "./file-urls";
import { redirectPolicy } from "./private-files";

const ROOT = join(__dirname, "..");
const SCAN_DIRS = ["app", "components", "contexts", "hooks", "lib"];

function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry.startsWith(".") || entry === "testing") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
    }
  };
  for (const d of SCAN_DIRS) walk(join(ROOT, d));
  return out;
}

describe("redirects never carry a credential where the app can prevent it", () => {
  const ORIGIN = "https://admin.kaptnow.com";
  const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("a first-party file request refuses redirects; a legacy signed GCS URL (no credential) keeps the default", () => {
    const first = classifyFileUrl(`/api/files/${UUID}`, ORIGIN);
    if (first.kind === "rejected") throw new Error("expected first party");
    expect(redirectPolicy(first)).toBe("error");
    const legacy = classifyFileUrl("https://storage.googleapis.com/b/o.pdf?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=ab", ORIGIN);
    if (legacy.kind === "rejected") throw new Error("expected legacy");
    expect(redirectPolicy(legacy)).toBe("follow");
  });

  it("the web-platform fetches of private files pass that policy", () => {
    const src = readFileSync(join(ROOT, "lib", "private-files.ts"), "utf8");
    const fetches = src.split("\n").filter((l) => /await fetch\(target\.url/.test(l));
    expect(fetches).toHaveLength(2);
    for (const line of fetches) expect(line).toContain("redirect: redirectPolicy(target)");
  });

  it("the first-party origin check is exact: scheme, host and port — no prefix or suffix matching", () => {
    const UUIDPATH = `/api/files/${UUID}`;
    expect(classifyFileUrl(`https://admin.kaptnow.com${UUIDPATH}`, ORIGIN).kind).toBe("first_party");
    for (const url of [
      `http://admin.kaptnow.com${UUIDPATH}`,
      `https://admin.kaptnow.com:444${UUIDPATH}`,
      `https://admin.kaptnow.com.attacker.example${UUIDPATH}`,
      `https://attacker.example/admin.kaptnow.com${UUIDPATH}`,
      `https://evil-admin.kaptnow.com${UUIDPATH}`,
      `https://kaptnow.com${UUIDPATH}`,
      `https://admin.kaptnow.com@attacker.example${UUIDPATH}`,
      `//admin.kaptnow.com${UUIDPATH}`,
      `https:\\\\admin.kaptnow.com${UUIDPATH}`,
    ]) {
      expect(classifyFileUrl(url, ORIGIN).kind, url).toBe("rejected");
    }
  });
});

describe("inventory: where a credential is attached by hand", () => {
  it("only the reviewed places build an Authorization header themselves, each from a trusted URL", () => {
    const hits = new Map<string, string>();
    for (const file of sources()) {
      const text = readFileSync(file, "utf8");
      if (/Authorization:\s*`Bearer/.test(text)) hits.set(relative(ROOT, file), text);
    }
    expect([...hits.keys()].sort()).toEqual(["app/contact/[id].tsx", "app/scan-review.tsx", "lib/file-urls.ts"]);
    // The two screens request only a card image resolved by trustedCardImageUrl (exact origin, scan-image path).
    for (const screen of ["app/contact/[id].tsx", "app/scan-review.tsx"]) {
      const src = hits.get(screen)!;
      expect(src, screen).toContain('from "@/lib/card-image-url"');
      expect(src, screen).toMatch(/trustedCardImageUrl\(/);
      expect(src, screen).not.toMatch(/\$\{\s*(base|getBaseUrl\(\))\s*\}\$\{/);
      expect(src, screen).not.toMatch(/\$\{\s*base\s*\}\/api\/scans/);
    }
  });

  it("no request is made with a credential to a URL built by concatenating the origin with server-supplied text", () => {
    for (const file of sources()) {
      const text = readFileSync(file, "utf8");
      expect(text, relative(ROOT, file)).not.toMatch(/\$\{\s*getBaseUrl\(\)\s*\}\$\{\s*contact/);
    }
  });
});
