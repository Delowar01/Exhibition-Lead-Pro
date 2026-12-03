// The review screen's online Save (lib/review-save.ts) and how the screens and
// the sync treat a card that is already saved, or whose scan is gone.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { alreadySavedContactId, scanReferenceGone } from "./api-failure";
import ar from "./i18n/locales/ar.json";
import en from "./i18n/locales/en.json";
import { enqueueItem, syncOwnedQueue, type QueueItem } from "./offline-queue-model";
import { classifySyncFailure, createPerformer, type SyncApi } from "./offline-sync";
import { saveReviewedOnline, withoutCardImage, type ReviewSaveApi } from "./review-save";

/** An answer of the API as the generated client raises it (status + parsed body). */
function http(status: number, data: unknown) {
  return Object.assign(new Error(`HTTP ${status}`), { name: "ApiError", status, data });
}
const offline = () => new TypeError("Network request failed");

const ALREADY = { code: "scan_already_saved", message: "This card is already saved as X.", contact: { id: 42 } };
const MATCH = { code: "existing_contact_found", message: "x", contact: { id: 9 }, matches: [], previousEvents: [], interactionCount: 1 };
const PAYLOAD = { firstName: "Edited", eventId: null, scanId: 7, cardImageUrl: "/api/scans/7/image" };

function api(opts: { scan?: () => Promise<unknown>; create?: (body: unknown) => Promise<unknown> } = {}) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const a: ReviewSaveApi = {
    getScan: async (id) => {
      calls.push(`getScan:${id}`);
      return opts.scan ? opts.scan() : { id, contactId: null };
    },
    createContact: async (body) => {
      calls.push("createContact");
      bodies.push(body);
      return opts.create ? opts.create(body) : { id: 100 };
    },
  };
  return { a, calls, bodies };
}

describe("api-failure: the two new answers", () => {
  it("alreadySavedContactId: only a 409 scan_already_saved with a contact id", () => {
    expect(alreadySavedContactId(http(409, ALREADY))).toBe(42);
    expect(alreadySavedContactId(http(409, MATCH))).toBeNull();
    expect(alreadySavedContactId(http(400, ALREADY))).toBeNull();
    expect(alreadySavedContactId(http(409, { ...ALREADY, contact: { id: "42" } }))).toBeNull();
    expect(alreadySavedContactId(http(409, { ...ALREADY, contact: null }))).toBeNull();
    expect(alreadySavedContactId(offline())).toBeNull();
    expect(alreadySavedContactId(null)).toBeNull();
  });

  it("scanReferenceGone: 404, or the API refusing the scan reference with 400", () => {
    expect(scanReferenceGone(http(404, { error: "Scan not found" }))).toBe(true);
    expect(scanReferenceGone(http(400, { error: "Invalid scanId" }))).toBe(true);
    expect(scanReferenceGone(http(400, { error: "Invalid cardImageUrl" }))).toBe(true);
    expect(scanReferenceGone(http(400, { error: "Validation failed", details: [] }))).toBe(false);
    expect(scanReferenceGone(http(400, { error: "Invalid eventId" }))).toBe(false);
    expect(scanReferenceGone(http(500, {}))).toBe(false);
    expect(scanReferenceGone(offline())).toBe(false);
  });
});

describe("saveReviewedOnline — B-3: a card whose scan was deleted is never saved without its image behind the user's back", () => {
  it("GET /scans/{id} 404: nothing is sent; the outcome asks the user", async () => {
    const { a, calls } = api({ scan: async () => Promise.reject(http(404, { error: "Scan not found" })) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: true }, a)).toEqual({ kind: "card-gone" });
    expect(calls).toEqual(["getScan:7"]);
  });

  it("POST /contacts refusing the scan reference (400 Invalid cardImageUrl / Invalid scanId): the outcome asks the user", async () => {
    for (const error of ["Invalid cardImageUrl", "Invalid scanId"]) {
      const { a, calls } = api({ create: async () => Promise.reject(http(400, { error })) });
      expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: false }, a), error).toEqual({ kind: "card-gone" });
      expect(calls).toEqual(["createContact"]);
    }
  });

  it("only when the user chose so: the details are sent without the scan and without the card image — once", async () => {
    const { a, calls, bodies } = api();
    const chosen = withoutCardImage(PAYLOAD);
    expect(chosen).toEqual({ firstName: "Edited", eventId: null, scanId: null, cardImageUrl: null });
    expect(PAYLOAD.scanId).toBe(7); // the reviewed payload itself is untouched
    expect(await saveReviewedOnline(chosen, { fromReviewQueue: true }, a)).toEqual({ kind: "saved", contactId: 100 });
    expect(calls).toEqual(["createContact"]); // no scan to ask about any more
    expect(bodies).toEqual([chosen]);
  });

  it("an unrelated 400 is a failure shown by the screen, not the card-gone choice", async () => {
    const err = http(400, { error: "Invalid eventId" });
    const { a } = api({ create: async () => Promise.reject(err) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: true }, a)).toEqual({ kind: "failed", error: err });
  });
});

describe("saveReviewedOnline — B-4: a card is saved once", () => {
  it("the scan already names a contact: nothing is created", async () => {
    const { a, calls } = api({ scan: async () => ({ id: 7, contactId: 55 }) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: true }, a)).toEqual({ kind: "already-saved", contactId: 55 });
    expect(calls).toEqual(["getScan:7"]);
  });

  it("the check fails without an answer of its own (5xx): the save is sent and the server's 409 scan_already_saved completes it", async () => {
    const { a, calls } = api({ scan: async () => Promise.reject(http(503, {})), create: async () => Promise.reject(http(409, ALREADY)) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: true }, a)).toEqual({ kind: "already-saved", contactId: 42 });
    expect(calls).toEqual(["getScan:7", "createContact"]);
  });

  it("a fresh capture (not from the review queue) is not checked first, and still meets the server's guard", async () => {
    const { a, calls } = api({ create: async () => Promise.reject(http(409, ALREADY)) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: false }, a)).toEqual({ kind: "already-saved", contactId: 42 });
    expect(calls).toEqual(["createContact"]);
  });

  it("the duplicate prompt stays the user's decision", async () => {
    const { a } = api({ create: async () => Promise.reject(http(409, MATCH)) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: true }, a)).toEqual({ kind: "existing-match", match: MATCH });
  });
});

describe("saveReviewedOnline — no answer keeps the reviewed card on the device", () => {
  it("the scan check without an answer: nothing is sent, the card is kept on the device", async () => {
    const { a, calls } = api({ scan: async () => Promise.reject(offline()) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: true }, a)).toEqual({ kind: "keep-offline", answerLost: true });
    expect(calls).toEqual(["getScan:7"]);
  });

  it("the save without an answer: kept, with the answer marked lost", async () => {
    const { a } = api({ create: async () => Promise.reject(offline()) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: true }, a)).toEqual({ kind: "keep-offline", answerLost: true });
  });

  it("an ended session: kept", async () => {
    const { a } = api({ create: async () => Promise.reject(http(401, { error: "Unauthorized" })) });
    expect(await saveReviewedOnline(PAYLOAD, { fromReviewQueue: false }, a)).toMatchObject({ kind: "keep-offline" });
  });
});

describe("the sync: a saved card whose scan is already linked elsewhere is done, not failed", () => {
  it("409 scan_already_saved on POST /contacts completes the item (the contact exists) and creates nothing else", async () => {
    const calls: string[] = [];
    const sapi: SyncApi = {
      createScan: async () => ({ id: 1 }),
      getScan: async (id) => (calls.push("getScan"), { id, contactId: null }),
      createContact: async () => {
        calls.push("createContact");
        throw http(409, ALREADY);
      },
      upsertOwnCard: async () => ({}),
    };
    let q: QueueItem[] = enqueueItem([], { kind: "contact", label: "c", source: "card", payload: { firstName: "x", scanId: 7, cardImageUrl: "/api/scans/7/image" } }, "11@1", 1, "c1")!;
    const r = await syncOwnedQueue({
      owner: "11@1",
      currentOwner: () => "11@1",
      isOnline: () => true,
      getQueue: () => q,
      setQueue: async (n) => ((q = n), true),
      perform: createPerformer({ api: sapi, loadImage: async () => "data:image/jpeg;base64,QUJD", language: () => "en" }),
      classify: classifySyncFailure,
      now: () => 1,
      force: true,
    });
    expect(calls).toEqual(["getScan", "createContact"]);
    expect(r.synced).toBe(1);
    expect(q).toEqual([]);
  });
});

describe("wiring of the review fixes in the screens", () => {
  const read = (rel: string) => readFileSync(resolve(__dirname, rel), "utf8");
  const review = read("../app/scan-review.tsx");
  const sync = read("../app/sync.tsx");

  it("B-2: a capture reviewed later keeps its captured event — never the active one", () => {
    expect(review).toContain("const eventId = reviewItemId ? (queuedForReview ? reviewEventId(queuedForReview) : capturedEventId) : activeEventId ?? null;");
    expect(sync).toContain('eventId: String(reviewEventId(item) ?? ""),');
  });

  it("B-3: the card-gone choice is explicit, cancellable, and the only path that drops the image", () => {
    const gone = review.slice(review.indexOf('case "card-gone":'), review.indexOf('case "existing-match":'));
    expect(gone).toContain('Alert.alert(t("scanReview.cardGoneTitle"), t("scanReview.cardGoneBody"), [');
    expect(gone).toContain('{ text: t("common.cancel"), style: "cancel" },');
    expect(gone).toContain('{ text: t("scanReview.saveWithoutImage"), onPress: () => void runOnce(() => send(withoutCardImage(body))) },');
    expect(review.split("withoutCardImage(").length - 1).toBe(1);
    for (const key of ["cardGoneTitle", "cardGoneBody", "saveWithoutImage"] as const) {
      expect(typeof en.scanReview[key]).toBe("string");
      expect(typeof ar.scanReview[key]).toBe("string");
    }
  });

  it("B-4: an already-saved card completes the review and opens its contact (review screen, its dialogs, batch review)", () => {
    const already = review.slice(review.indexOf('case "already-saved":'), review.indexOf('case "keep-offline":'));
    expect(already).toContain("if (reviewItemId) await completeReview(reviewItemId);");
    expect(already).toContain("router.replace(`/contact/${outcome.contactId}`);");
    expect(review.match(/await openAlreadySaved\(err\);/g)?.length).toBe(2);
    const batch = read("../app/batch-review.tsx");
    expect(batch).toMatch(/if \(alreadySavedContactId\(err\) !== null\) \{\s*createContact\.reset\(\);\s*setSavedCount/);
  });

  it("B-1: the Sync Center opens a contact draft with its own details, scan link and source", () => {
    expect(sync).toContain('const draft = item.kind === "contact";');
    expect(sync).toContain("const scanId = draft ? scanLinkOf(item) : item.scanId;");
    expect(sync).toContain("data: JSON.stringify(draft ? contactToExtracted(item.payload) : item.extracted ?? {}),");
    expect(sync).toContain('source: item.source || "card",');
    expect(review).toContain('const draft = queuedForReview?.kind === "contact" ? queuedForReview.payload : undefined;');
  });

  it("B-5: review items are not queued work — Sync now, Home and More use the queued count", () => {
    expect(sync).toContain("const canSync = isOnline && queuedCount > 0 && !isSyncing;");
    expect(sync).not.toContain("queue.length > 0 && !isSyncing");
    const home = read("../app/(tabs)/index.tsx");
    expect(home).toContain('t("sync.queuedItems", { count: queuedCount })');
    expect(home).toContain('t("home.reviewBanner", { count: reviewCount })');
  });

  it("the Review button is announced as a button with the capture's name (EN / AR)", () => {
    const button = sync.slice(sync.indexOf("testID={`button-review-${item.id}`}"), sync.indexOf('t("sync.reviewAction")}'));
    expect(button).toContain('accessibilityRole="button"');
    expect(button).toContain('accessibilityLabel={t("sync.reviewActionLabel", { name: title })}');
    expect(en.sync.reviewActionLabel).toContain("{{name}}");
    expect(ar.sync.reviewActionLabel).toContain("{{name}}");
  });

  it("the two unused sentences are gone from both languages", () => {
    for (const key of ["savedCount", "duplicateKept"]) {
      expect(key in en.capture, `en capture.${key}`).toBe(false);
      expect(key in ar.capture, `ar capture.${key}`).toBe(false);
    }
  });
});
