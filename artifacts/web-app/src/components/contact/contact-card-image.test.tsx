import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Radix's AvatarImage renders nothing until the browser has loaded the image,
// so under react-dom/server it is replaced by a plain <img> carrying the same
// props: what is asserted is the src the portal would hand to the browser.
vi.mock("@/components/ui/avatar", () => ({
  AvatarImage: (props: { src?: string; alt?: string; className?: string }) => <img {...props} />,
}));

import { ContactCardImage } from "./ContactCardImage";
import { safeCardImageSrc } from "@/lib/card-image";

const html = (value: unknown) => renderToStaticMarkup(<ContactCardImage cardImageUrl={value as string} className="object-cover" />);
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("ContactCardImage — the portal renders only the tenant's scan image or an inline image", () => {
  it("renders the same-origin scan-image path and an inline png / jpeg / webp image", () => {
    // (React 19 also emits a <link rel="preload"> for the same src.)
    expect(html("/api/scans/42/image")).toContain('<img src="/api/scans/42/image" alt="" class="object-cover"/>');
    for (const mime of ["png", "jpeg", "webp"]) {
      const value = PNG.replace("image/png", `image/${mime}`);
      expect(html(value)).toContain(`src="${value}"`);
    }
  });

  it("renders nothing for an external, deceptive or other-scheme value — no request leaves the portal", () => {
    for (const value of [
      "https://attacker.example/pixel.png",
      "//attacker.example/api/scans/1/image",
      "@attacker.example/x.jpg",
      "https://admin.kaptnow.com/api/scans/1/image",
      "/api/scans/1/image?track=1",
      "/api/scans/1/image#x",
      "/api/scans/../users/1/image",
      "/api/scans/%31/image",
      "/api/files/0f8fad5b-d9cb-469f-a165-70867728950e",
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      "data:text/html;base64,PGgxPng8L2gxPg==",
      " /api/scans/1/image",
      "",
      null,
      undefined,
    ]) {
      expect(html(value), String(value)).toBe("");
      expect(safeCardImageSrc(value), String(value)).toBeUndefined();
    }
  });

  it("the contact header and the overview use it, and never hand the stored value to an <img> directly", () => {
    for (const file of ["ContactHero.tsx", "OverviewWorkspace.tsx"]) {
      const src = readFileSync(path.resolve(import.meta.dirname, file), "utf8");
      expect(src, file).toContain("<ContactCardImage cardImageUrl={contact.cardImageUrl}");
      expect(src, file).not.toMatch(/src=\{contact\.cardImageUrl\}/);
    }
  });

  it("the Scan page stores only a form the API accepts (no 400 for an odd browser MIME type)", () => {
    const scan = readFileSync(path.resolve(import.meta.dirname, "../../pages/admin/Scan.tsx"), "utf8");
    expect(scan).toContain("cardImageUrl: safeCardImageSrc(cardImage) ?? null,");
    expect(safeCardImageSrc("data:application/octet-stream;base64,QUJD")).toBeUndefined();
  });
});
