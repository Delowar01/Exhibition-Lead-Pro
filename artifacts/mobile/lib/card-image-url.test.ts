import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { trustedCardImageUrl } from "./card-image-url";

const ORIGIN = "https://admin.kaptnow.com";

describe("trustedCardImageUrl: only the API's own scan-image route on the API origin", () => {
  it("accepts the relative scan-image path this app stores and resolves it on the API origin", () => {
    expect(trustedCardImageUrl("/api/scans/42/image", ORIGIN)).toBe("https://admin.kaptnow.com/api/scans/42/image");
    expect(trustedCardImageUrl("/api/scans/42/image", `${ORIGIN}/`)).toBe("https://admin.kaptnow.com/api/scans/42/image");
    expect(trustedCardImageUrl("/api/scans/7/image", "http://localhost:80")).toBe("http://localhost/api/scans/7/image");
  });

  it("refuses text that would move the request to another host (the session token would go with it)", () => {
    // What the earlier `${origin}${cardImageUrl}` produced, and where it pointed:
    const naive = (raw: string) => new URL(`${ORIGIN}${raw}`).host;
    expect(naive("@attacker.example/x.jpg")).toBe("attacker.example");
    expect(naive(".attacker.example/api/scans/1/image")).toBe("admin.kaptnow.com.attacker.example");
    expect(naive(":443@attacker.example/x")).toBe("attacker.example");

    for (const raw of [
      "@attacker.example/x.jpg",
      ".attacker.example/api/scans/1/image",
      ":443@attacker.example/x",
      "//attacker.example/api/scans/1/image",
      "https://attacker.example/api/scans/1/image",
      "https://admin.kaptnow.com@attacker.example/api/scans/1/image",
      "https://admin.kaptnow.com.attacker.example/api/scans/1/image",
    ]) {
      expect(trustedCardImageUrl(raw, ORIGIN), raw).toBeNull();
    }
  });

  it("refuses every other form: other routes, absolute URLs, data URLs, query, hash, dot segments, encodings, whitespace", () => {
    for (const raw of [
      "https://admin.kaptnow.com/api/scans/1/image",
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      "/api/files/0f8fad5b-d9cb-469f-a165-70867728950e",
      "/api/scans/1/image?x=1",
      "/api/scans/1/image#a",
      "/api/scans/1/image/",
      "/api/scans/../users/1/image",
      "/api/scans/%2e%2e/image",
      "/api/scans/0/image",
      "/api/scans/-1/image",
      "/api/scans/1e3/image",
      "/API/scans/1/image",
      " /api/scans/1/image",
      "/api/scans/1/image\n",
      "api/scans/1/image",
      "",
    ]) {
      expect(trustedCardImageUrl(raw, ORIGIN), JSON.stringify(raw)).toBeNull();
    }
    for (const raw of [null, undefined, 42, {}, ["/api/scans/1/image"]]) {
      expect(trustedCardImageUrl(raw, ORIGIN)).toBeNull();
    }
  });

  it("requests nothing without a usable API origin", () => {
    for (const origin of [null, undefined, "", "   ", "not a url", "ftp://admin.kaptnow.com", "https://user:pw@admin.kaptnow.com"]) {
      expect(trustedCardImageUrl("/api/scans/1/image", origin), String(origin)).toBeNull();
    }
  });
});

describe("wiring: the contact screen requests its card image only through trustedCardImageUrl", () => {
  const screen = readFileSync(join(__dirname, "..", "app", "contact", "[id].tsx"), "utf8");

  it("never appends the stored value to the API origin", () => {
    expect(screen).not.toMatch(/\$\{\s*(base|getBaseUrl\(\))\s*\}\$\{\s*contact/);
    expect(screen).not.toMatch(/getBaseUrl\(\)\s*\+\s*contact/);
  });

  it("the viewer, save, share and header avatar all resolve the image through the helper", () => {
    const uses = screen.match(/trustedCardImageUrl\(contact(\?)?\.cardImageUrl, getBaseUrl\(\)\)/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(5);
  });
});
