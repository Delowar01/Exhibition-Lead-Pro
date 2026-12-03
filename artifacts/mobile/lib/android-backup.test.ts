// Release candidate: no app data (offline queue with captured contacts, card
// photos, tenant settings) is copied by Android Auto Backup or by
// device-to-device transfer. plugins/withNoAppDataBackup.js applies it at the
// next native build; this pins the settings and the generated rules.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const plugin = require("../plugins/withNoAppDataBackup.js") as {
  setNoAppDataBackup: (m: unknown) => { manifest: { application: Array<{ $: Record<string, string> }> } };
  dataExtractionRulesXml: () => string;
  writeRules: (root: string) => string;
  RULES_REF: string;
};
const app = JSON.parse(readFileSync(join(__dirname, "..", "app.json"), "utf8")) as {
  expo: { android: { allowBackup?: boolean }; plugins: Array<string | [string, Record<string, unknown>]> };
};

// Every domain of Android's data extraction rules, device-protected storage included.
const DOMAINS = ["root", "file", "database", "sharedpref", "external", "device_root", "device_file", "device_database", "device_sharedpref"];

describe("Android backup and device transfer are off for app data", () => {
  it("the manifest: allowBackup false, our exclude-everything extraction rules, no backup-content rules", () => {
    const manifest = {
      manifest: {
        application: [
          {
            $: {
              "android:name": ".MainApplication",
              "android:allowBackup": "true",
              "android:fullBackupContent": "@xml/secure_store_backup_rules",
              "android:dataExtractionRules": "@xml/secure_store_data_extraction_rules",
            },
          },
        ],
      },
    };
    const attrs = plugin.setNoAppDataBackup(manifest).manifest.application[0]!.$;
    expect(attrs["android:allowBackup"]).toBe("false");
    expect(attrs["android:dataExtractionRules"]).toBe(plugin.RULES_REF);
    expect(attrs["android:fullBackupContent"]).toBeUndefined();
  });

  it("the rules exclude every domain from cloud backup AND from device-to-device transfer, and include nothing", () => {
    const xml = plugin.dataExtractionRulesXml();
    expect(xml).not.toContain("<include");
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = xml.slice(xml.indexOf(`<${section}>`), xml.indexOf(`</${section}>`));
      expect(body.length, section).toBeGreaterThan(0);
      for (const domain of DOMAINS) expect(body, `${section} ${domain}`).toContain(`<exclude domain="${domain}" path="." />`);
      expect(body.match(/<exclude /g)?.length, section).toBe(DOMAINS.length);
    }
  });

  it("the rules resource is written where the manifest reference points", () => {
    const root = mkdtempSync(join(tmpdir(), "no-backup-"));
    try {
      const file = plugin.writeRules(root);
      expect(file).toBe(join(root, "app", "src", "main", "res", "xml", `${plugin.RULES_REF.replace("@xml/", "")}.xml`));
      expect(readFileSync(file, "utf8")).toBe(plugin.dataExtractionRulesXml());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("app.json: backup off, the plugin active, expo-secure-store not installing its own (narrower) rules", () => {
    expect(app.expo.android.allowBackup).toBe(false);
    expect(app.expo.plugins).toContain("./plugins/withNoAppDataBackup");
    const secureStore = app.expo.plugins.find((p) => Array.isArray(p) && p[0] === "expo-secure-store") as [string, Record<string, unknown>] | undefined;
    expect(secureStore?.[1]).toMatchObject({ configureAndroidBackup: false });
    expect(app.expo.plugins).not.toContain("expo-secure-store");
  });
});
