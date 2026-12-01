// Owner ruling (release candidate): rapid capture and the offline queue stay,
// but a finalized CRM contact is created ONLY by a person's explicit Save.
// A card the server has read is kept on the device, per account, as a card
// WAITING FOR REVIEW; the sync never turns it into a contact. A contact that
// was reviewed and saved while offline still syncs by itself, exactly once.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import ar from "./i18n/locales/ar.json";
import en from "./i18n/locales/en.json";
import {
  autoSyncCandidates,
  completeOwnedReview,
  enqueueItem,
  ownedReviewItem,
  parseStoredQueue,
  queueCounts,
  replaceReviewWithContact,
  serializeQueue,
  syncOwnedQueue,
  syncTargets,
  visibleQueue,
  type QueueItem,
} from "./offline-queue-model";
import { classifySyncFailure, createPerformer, type SyncApi } from "./offline-sync";

const A = "11@1";
const B = "22@2";
const NOW = 1_800_000_000_000;

const readCard = { kind: "scan" as const, label: "Card", source: "card", scanId: 7, extracted: { firstName: "Read", email: "read@example.test" }, eventId: 3 };

function reviewQueue(owner = A, id = "r1"): QueueItem[] {
  return enqueueItem([], readCard, owner, NOW, id, "review")!;
}

describe("a card waiting for review — the model", () => {
  it("only a scan the server has read can wait for review", () => {
    expect(reviewQueue()[0]).toMatchObject({ id: "r1", status: "review", owner: A, scanId: 7 });
    expect(enqueueItem([], { kind: "scan", label: "x", source: "card", imageFile: "x.jpg" }, A, NOW, "x", "review")).toBeNull();
    expect(enqueueItem([], { kind: "contact", label: "x", source: "manual", payload: { firstName: "x" } }, A, NOW, "x", "review")).toBeNull();
    expect(enqueueItem([], readCard, null, NOW, "x", "review")).toBeNull();
  });

  it("is never sent by a run — automatic, forced, or after any delay — and is counted on its own", () => {
    const q = reviewQueue();
    expect(syncTargets(q, A)).toEqual([]);
    expect(syncTargets(q, A, { now: NOW + 10 ** 9, force: true })).toEqual([]);
    expect(autoSyncCandidates(q, A)).toEqual([]);
    // Counted on its own, and NOT as queued work: a sync can do nothing for it.
    expect(queueCounts(q, A)).toEqual({ pending: 0, failed: 0, conflicts: 0, review: 1, queued: 0 });
  });

  it("belongs to its account: another account neither sees, counts, completes nor replaces it", () => {
    const q = reviewQueue(A);
    expect(visibleQueue(q, B)).toEqual([]);
    expect(queueCounts(q, B).review).toBe(0);
    expect(ownedReviewItem(q, "r1", B)).toBeNull();
    expect(completeOwnedReview(q, "r1", B)).toBe(q);
    expect(replaceReviewWithContact(q, "r1", B, { kind: "contact", label: "x", source: "card", payload: { scanId: 7 } }, NOW, "c1")).toBeNull();
  });

  it("survives a restart as a card waiting for review; a damaged entry never becomes one by itself", () => {
    const back = parseStoredQueue(serializeQueue(reviewQueue()));
    expect(back[0]).toMatchObject({ status: "review", scanId: 7, owner: A });
    expect(back[0]!.extracted).toMatchObject({ firstName: "Read" });
    const raw = JSON.stringify([
      { id: "a", kind: "scan", status: "review", owner: A, label: "", source: "card", createdAt: 1, attempts: 0 }, // no scan id
      // A contact a person saved (this build stamps it) is never a review item.
      { id: "b", kind: "contact", status: "review", owner: A, label: "", source: "card", payload: { scanId: 7 }, createdAt: 1, attempts: 0, reviewed: true },
      { id: "c", kind: "contact", status: "review", owner: A, label: "", source: "manual", payload: { firstName: "typed" }, createdAt: 1, attempts: 0 },
    ]);
    for (const it of parseStoredQueue(raw)) expect(it.status, it.id).toBe("pending");
  });

  it("completing the review removes exactly the owner's review item and nothing else", () => {
    let q = reviewQueue(A, "r1");
    q = enqueueItem(q, { kind: "contact", label: "m", source: "manual", payload: { firstName: "m" } }, A, NOW, "m1")!;
    expect(completeOwnedReview(q, "m1", A)).toBe(q); // not a review item
    expect(completeOwnedReview(q, "nope", A)).toBe(q);
    expect(completeOwnedReview(q, "r1", A).map((it) => it.id)).toEqual(["m1"]);
  });

  it("an offline Save replaces the review item by the reviewed contact in ONE change, and only for the same scan", () => {
    const q = reviewQueue();
    const draft = { kind: "contact" as const, label: "Read", source: "card", payload: { firstName: "Edited", scanId: 7, cardImageUrl: "/api/scans/7/image" } };
    const next = replaceReviewWithContact(q, "r1", A, draft, NOW, "c1")!;
    expect(next.map((it) => `${it.id}:${it.kind}:${it.status}`)).toEqual(["c1:contact:pending"]);
    expect(next[0]!.payload).toMatchObject({ firstName: "Edited", scanId: 7 });
    expect(replaceReviewWithContact(q, "r1", A, { ...draft, payload: { ...draft.payload, scanId: 8 } }, NOW, "c2")).toBeNull();
    expect(replaceReviewWithContact(q, "r1", A, { kind: "scan", label: "x", source: "card", scanId: 7 }, NOW, "c3")).toBeNull();
    expect(replaceReviewWithContact(q, "missing", A, draft, NOW, "c4")).toBeNull();
  });
});

describe("a card waiting for review — the sync", () => {
  function server(contactOfScan: number | null = null) {
    const calls: string[] = [];
    const api: SyncApi = {
      createScan: async () => {
        calls.push("createScan");
        return { id: 7, extractedData: { firstName: "Read" } };
      },
      getScan: async (id) => {
        calls.push("getScan");
        return { id, contactId: contactOfScan, extractedData: { firstName: "Read" } };
      },
      createContact: async () => {
        calls.push("createContact");
        return { id: 99 };
      },
      upsertOwnCard: async () => ({}),
    };
    return { api, calls };
  }

  async function run(queue: QueueItem[], api: SyncApi, setQueue?: (next: QueueItem[]) => boolean) {
    let q = queue;
    const uploaded: string[] = [];
    const synced: string[] = [];
    const result = await syncOwnedQueue({
      owner: A,
      currentOwner: () => A,
      isOnline: () => true,
      getQueue: () => q,
      setQueue: async (next) => {
        q = next;
        return setQueue ? setQueue(next) : true;
      },
      perform: createPerformer({ api, loadImage: async () => "data:image/jpeg;base64,QUJD", language: () => "en" }),
      classify: classifySyncFailure,
      now: () => NOW,
      force: true,
      onUploaded: (it) => uploaded.push(it.id),
      onSynced: (it) => {
        synced.push(it.id);
      },
    });
    return { result, queue: q, uploaded, synced };
  }

  it("a queued photo is read and handed to review: no contact request, not finished, its photo kept", async () => {
    const { api, calls } = server();
    const q = enqueueItem([], { kind: "scan", label: "c", source: "card", imageFile: "x.jpg" }, A, NOW, "s1")!;
    const out = await run(q, api);
    expect(calls).toEqual(["createScan"]);
    expect(out.result).toMatchObject({ toReview: 1, synced: 0 });
    expect(out.queue[0]).toMatchObject({ id: "s1", status: "review", scanId: 7, imageFile: "x.jpg" });
    expect(out.uploaded).toEqual([]);
    expect(out.synced).toEqual([]);
  });

  it("a reviewed and saved card (a contact naming its scan) syncs by itself — once, and not at all if already saved", async () => {
    const reviewed = enqueueItem([], { kind: "contact", label: "c", source: "card", payload: { firstName: "Edited", scanId: 7 } }, A, NOW, "c1")!;
    const fresh = server(null);
    const first = await run(reviewed, fresh.api);
    expect(fresh.calls).toEqual(["getScan", "createContact"]);
    expect(first.queue).toEqual([]);
    const already = server(99);
    const second = await run(reviewed, already.api);
    expect(already.calls).toEqual(["getScan"]); // the scan names its contact: nothing created twice
    expect(second.queue).toEqual([]);
  });

  it("an unreviewed reading is never turned into a contact, however often it is retried", async () => {
    const { api, calls } = server();
    let q = enqueueItem([], { kind: "scan", label: "c", source: "card", scanId: 7, extracted: {} }, A, NOW, "s1")!;
    for (let i = 0; i < 5; i += 1) q = (await run(q, api)).queue;
    expect(calls).not.toContain("createContact");
    expect(q[0]).toMatchObject({ status: "review" });
  });
});

describe("wiring: no screen and no sync path creates a contact from an unreviewed capture", () => {
  const read = (rel: string) => readFileSync(resolve(__dirname, rel), "utf8");

  it("the sync's scan path makes no contact request", () => {
    const sync = read("./offline-sync.ts");
    const body = sync.slice(sync.indexOf("async function performScan("), sync.indexOf("async function performLinkedContact("));
    expect(body.length).toBeGreaterThan(100);
    expect(body).not.toContain("createContact");
    expect(body).toContain('return "review";');
  });

  it("rapid capture keeps the reading for review and makes no contact request", () => {
    const camera = read("../app/capture-camera.tsx");
    expect(camera).not.toContain("createContact");
    expect(camera).toContain("await keepForLater(null, gps, { scanId: scan.id, extracted }, capturedBy);");
    const provider = read("../contexts/OfflineContext.tsx");
    expect(provider).toContain('itemOwner, id, "review");');
  });

  it("QR and NFC always open the review screen; neither keeps a contact by itself", () => {
    for (const screen of ["../app/capture-qr.tsx", "../app/capture-nfc.tsx"]) {
      const src = read(screen);
      expect(src, screen).not.toContain("enqueueContact");
      expect(src, screen).not.toContain("useOffline");
      expect(src, screen).toContain('pathname: "/scan-review"');
    }
  });

  it("the review screen: an offline Save replaces the review item, an online Save asks the scan first and completes the review", () => {
    const review = read("../app/scan-review.tsx");
    expect(review).toContain("reviewItemId ? await saveReviewedOffline(reviewItemId, body, meta) : await enqueueContact(body, meta)");
    // The online Save is saveReviewedOnline (lib/review-save.ts, tested on its own): scan first, then the contact.
    expect(review).toContain("await saveReviewedOnline(body, { fromReviewQueue: reviewItemId !== null }, {");
    expect(review).toContain("getScan: (id) => getScan(id),");
    expect(review).toContain("createContact: (data) => createContact.mutateAsync({ data }),");
    expect(review).not.toContain("createContact.mutateAsync({ data: payload })");
    expect(review).toMatch(/case "saved":\s*if \(reviewItemId\) await completeReview\(reviewItemId\);/);
  });

  it("the Sync Center offers Review for such a card and passes its id to the review screen", () => {
    const sync = read("../app/sync.tsx");
    expect(sync).toContain('it.status === "review"');
    expect(sync).toContain("reviewItemId: item.id,");
    expect(sync).toContain('pathname: "/scan-review"');
  });

  it("every new sentence exists in English and Arabic", () => {
    for (const key of ["toReviewSection", "toReview", "reviewAction", "reviewHint"] as const) {
      expect(typeof en.sync[key]).toBe("string");
      expect(typeof ar.sync[key]).toBe("string");
    }
    expect(en.capture.readyForReview).toContain("{{name}}");
    expect(ar.capture.readyForReview).toContain("{{name}}");
    expect(en.home.reviewBanner_other).toContain("{{count}}");
    expect(ar.home.reviewBanner_other).toContain("{{count}}");
    expect(en.capture.modeRapidDesc).not.toMatch(/saves instantly/);
  });
});
