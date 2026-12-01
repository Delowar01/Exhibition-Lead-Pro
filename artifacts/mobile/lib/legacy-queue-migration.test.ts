// A device upgraded from the previous build (433616b / cd08c733) with captures
// still in its offline queue. That build queued an OFFLINE QR / vCard / NFC
// capture straight as a contact — `{kind:"contact", source:"qr"|"nfc", payload}`
// — with no review screen. It cannot be told apart from a card that was reviewed
// and saved offline (same shape, same source), so this build treats every
// contact item WITHOUT its `reviewed` stamp as a draft waiting for review —
// except a typed manual entry (source "manual"), which only ever came from the
// manual form's explicit Save. Owner ruling: no CRM contact from unreviewed capture.
import { describe, expect, it } from "vitest";

import {
  autoSyncCandidates,
  enqueueItem,
  isUnreviewedLegacyContact,
  ownedReviewItem,
  parseStoredQueue,
  queueCounts,
  replaceReviewWithContact,
  retryOwnedItem,
  reviewEventId,
  serializeQueue,
  syncOwnedQueue,
  syncTargets,
  type QueueItem,
} from "./offline-queue-model";
import { classifySyncFailure, contactToExtracted, createPerformer, extractedToContact, type SyncApi } from "./offline-sync";

const A = "11@1";
const NOW = 1_800_000_000_000;

// Exactly what 433616b stored (OfflineContext.enqueueContact → enqueueItem → serializeQueue):
// capture-qr.tsx / capture-nfc.tsx while offline, scan-review.tsx's offline Save,
// capture-manual.tsx's offline Save — in every state an item could be left in.
const QR_PAYLOAD = { firstName: "Qasim", lastName: "Rahman", jobTitle: null, contactCompany: "QR Co", email: "q@example.test", mobile: null, officePhone: null, website: null, linkedin: null, country: null, address: null, eventId: null };
const LEGACY_QUEUE_433616B = JSON.stringify([
  { id: "1763630000001-qrpend1", kind: "contact", label: "Qasim Rahman", source: "qr", payload: QR_PAYLOAD, status: "pending", createdAt: 1763630000001, attempts: 0, owner: A },
  { id: "1763630000002-nfcpen2", kind: "contact", label: "Nadia", source: "nfc", payload: { firstName: "Nadia", lastName: null, contactCompany: "NFC Co", eventId: 4, source: "nfc" }, status: "pending", createdAt: 1763630000002, attempts: 0, owner: A },
  { id: "1763630000003-qrfail3", kind: "contact", label: "Failed QR", source: "qr", payload: { firstName: "Failed", eventId: null }, status: "failed", createdAt: 1763630000003, attempts: 3, owner: A, lastError: "Server error", errorKind: "server", retryable: true },
  { id: "1763630000004-nfccon4", kind: "contact", label: "Conflict NFC", source: "nfc", payload: { firstName: "Conflict", email: "c@example.test", eventId: null, source: "nfc" }, status: "conflict", createdAt: 1763630000004, attempts: 1, owner: A, conflict: { contactId: 77, name: "Conflict Person" }, resolution: { mode: "create_separate" } },
  { id: "1763630000005-qrsync5", kind: "contact", label: "Interrupted", source: "qr", payload: { firstName: "Interrupted", eventId: null }, status: "syncing", createdAt: 1763630000005, attempts: 1, owner: A },
  { id: "1763630000006-cardsv6", kind: "contact", label: "Card Saved", source: "card", payload: { firstName: "Card", notes: "met at booth", scanId: 31, cardImageUrl: "/api/scans/31/image", eventId: 9 }, status: "pending", createdAt: 1763630000006, attempts: 0, owner: A },
  { id: "1763630000007-manual7", kind: "contact", label: "Typed Person", source: "manual", payload: { firstName: "Typed", email: "t@example.test", eventId: null }, status: "pending", createdAt: 1763630000007, attempts: 0, owner: A },
]);
const DRAFT_IDS = ["1763630000001-qrpend1", "1763630000002-nfcpen2", "1763630000003-qrfail3", "1763630000004-nfccon4", "1763630000005-qrsync5", "1763630000006-cardsv6"];
const MANUAL_ID = "1763630000007-manual7";

function server(contactOfScan: number | null = null) {
  const calls: string[] = [];
  const created: unknown[] = [];
  const api: SyncApi = {
    createScan: async () => {
      calls.push("createScan");
      return { id: 1, extractedData: {} };
    },
    getScan: async (id) => {
      calls.push("getScan");
      return { id, contactId: contactOfScan, extractedData: {} };
    },
    createContact: async (body) => {
      calls.push("createContact");
      created.push(body);
      return { id: 500 + created.length };
    },
    upsertOwnCard: async () => ({}),
  };
  return { api, calls, created };
}

async function sync(queue: QueueItem[], api: SyncApi): Promise<QueueItem[]> {
  let q = queue;
  await syncOwnedQueue({
    owner: A,
    currentOwner: () => A,
    isOnline: () => true,
    getQueue: () => q,
    setQueue: async (next) => {
      q = next;
      return true;
    },
    perform: createPerformer({ api, loadImage: async () => "data:image/jpeg;base64,QUJD", language: () => "en" }),
    classify: classifySyncFailure,
    now: () => NOW + 10 ** 9,
    force: true,
  });
  return q;
}

describe("migration of a queue written by the previous build (433616b)", () => {
  it("only a typed manual entry is an old contact a person saved; every other unstamped contact is a draft", () => {
    expect(isUnreviewedLegacyContact("manual", false)).toBe(false);
    for (const source of ["qr", "nfc", "linkedin", "signature", "card", "badge", "", undefined, null, 7]) {
      expect(isUnreviewedLegacyContact(source, false), String(source)).toBe(true);
      expect(isUnreviewedLegacyContact(source, true), String(source)).toBe(false);
    }
  });

  it("on load: every unreviewed QR / NFC / card contact waits for review, in whatever state it was left; the manual entry stays as stored", () => {
    const q = parseStoredQueue(LEGACY_QUEUE_433616B);
    for (const id of DRAFT_IDS) {
      const it = q.find((x) => x.id === id)!;
      expect(it.status, id).toBe("review");
      expect(it.reviewed, id).toBeUndefined();
      // Nothing of the old attempt decides for the user: no stored conflict decision, no error, no doubt flag.
      expect(it.conflict, id).toBeUndefined();
      expect(it.resolution, id).toBeUndefined();
      expect(it.uncertain, id).toBeUndefined();
      expect(it.errorKind, id).toBeUndefined();
      expect(ownedReviewItem(q, id, A), id).not.toBeNull();
    }
    const manual = q.find((x) => x.id === MANUAL_ID)!;
    expect(manual).toMatchObject({ status: "pending", source: "manual", payload: { firstName: "Typed" } });
    expect(manual.reviewed).toBeUndefined();
    // Not queued work: the drafts are counted on their own.
    expect(queueCounts(q, A)).toEqual({ pending: 1, failed: 0, conflicts: 0, review: 6, queued: 1 });
    expect(syncTargets(q, A, { now: NOW + 10 ** 9, force: true }).map((it) => it.id)).toEqual([MANUAL_ID]);
    expect(autoSyncCandidates(q, A).map((it) => it.id)).toEqual([MANUAL_ID]);
    // Stable across restarts.
    expect(parseStoredQueue(serializeQueue(q)).filter((it) => it.status === "review").map((it) => it.id).sort()).toEqual([...DRAFT_IDS].sort());
  });

  it("zero createContact for the unreviewed captures before review (only the typed manual entry is sent), however often it runs", async () => {
    const { api, calls, created } = server();
    let q = parseStoredQueue(LEGACY_QUEUE_433616B);
    for (let i = 0; i < 4; i += 1) q = await sync(q, api);
    expect(calls).toEqual(["createContact"]);
    expect(created).toEqual([expect.objectContaining({ firstName: "Typed" })]);
    expect(q.map((it) => it.id).sort()).toEqual([...DRAFT_IDS].sort());
    expect(q.every((it) => it.status === "review")).toBe(true);
  });

  it("after the person's Save: exactly ONE createContact for that capture, with the reviewed details — then none", async () => {
    const { api, calls, created } = server();
    let q = (parseStoredQueue(LEGACY_QUEUE_433616B)).filter((it) => it.id !== MANUAL_ID);
    q = await sync(q, api);
    expect(calls).toEqual([]);

    const draft = ownedReviewItem(q, "1763630000001-qrpend1", A)!;
    // The review screen shows what the old build queued …
    expect(contactToExtracted(draft.payload)).toEqual({ firstName: "Qasim", lastName: "Rahman", company: "QR Co", email: "q@example.test" });
    // … and saves it under the event it was captured at: none.
    expect(reviewEventId(draft)).toBeNull();
    const saved = replaceReviewWithContact(
      q,
      draft.id,
      A,
      { kind: "contact", label: "Qasim Rahman", source: "qr", payload: { ...extractedToContact(contactToExtracted(draft.payload)), jobTitle: "Buyer", eventId: reviewEventId(draft) } },
      NOW,
      "c-saved",
    )!;
    expect(saved.find((it) => it.id === "c-saved")).toMatchObject({ status: "pending", reviewed: true });
    expect(saved.find((it) => it.id === draft.id)).toBeUndefined();
    // Survives a restart as a saved contact, not a draft.
    q = parseStoredQueue(serializeQueue(saved));
    expect(q.find((it) => it.id === "c-saved")).toMatchObject({ status: "pending", reviewed: true });

    q = await sync(q, api);
    expect(calls).toEqual(["createContact"]);
    expect(created).toEqual([expect.objectContaining({ firstName: "Qasim", jobTitle: "Buyer", email: "q@example.test", eventId: null })]);
    q = await sync(q, api);
    q = await sync(q, api);
    expect(calls).toEqual(["createContact"]);
    expect(q.find((it) => it.id === "c-saved")).toBeUndefined();
    expect(q.filter((it) => it.status === "review")).toHaveLength(DRAFT_IDS.length - 1);
  });

  it("a saved card that names its scan asks the scan first: one createContact, or none when the card is already a contact", async () => {
    const parsed = parseStoredQueue(LEGACY_QUEUE_433616B);
    const draft = ownedReviewItem(parsed, "1763630000006-cardsv6", A)!;
    expect(reviewEventId(draft)).toBe(9);
    const save = (q: QueueItem[]) =>
      replaceReviewWithContact(q, draft.id, A, { kind: "contact", label: "Card", source: "card", payload: { ...draft.payload, firstName: "Card Edited" } }, NOW, "c-card")!;

    const fresh = server(null);
    let q = await sync(save(parsed.filter((it) => it.id === draft.id)), fresh.api);
    expect(fresh.calls).toEqual(["getScan", "createContact"]);
    expect(fresh.created).toEqual([expect.objectContaining({ firstName: "Card Edited", scanId: 31, cardImageUrl: "/api/scans/31/image", notes: "met at booth", eventId: 9 })]);
    expect(q).toEqual([]);

    const already = server(600);
    q = await sync(save(parsed.filter((it) => it.id === draft.id)), already.api);
    expect(already.calls).toEqual(["getScan"]);
    expect(q).toEqual([]);
  });

  it("the reviewer's proof case: the old offline QR / NFC captures are no longer created as contacts", async () => {
    const legacy = JSON.stringify([
      { id: "q1", kind: "contact", status: "pending", owner: A, label: "QR Person", source: "qr", createdAt: 1, attempts: 0, eventId: null, payload: { firstName: "QR", lastName: "Person", eventId: null } },
      { id: "n1", kind: "contact", status: "pending", owner: A, label: "NFC Person", source: "nfc", createdAt: 1, attempts: 0, eventId: null, payload: { firstName: "NFC", source: "nfc", eventId: null } },
    ]);
    const { api, calls } = server();
    const q = await sync(parseStoredQueue(legacy), api);
    expect(calls).toEqual([]);
    expect(q.map((it) => `${it.id}:${it.status}`)).toEqual(["q1:review", "n1:review"]);
  });

  it("this build stamps every contact a person saved, so it is never taken for a draft", () => {
    const stored = serializeQueue(
      replaceReviewWithContact(parseStoredQueue(LEGACY_QUEUE_433616B), "1763630000002-nfcpen2", A, { kind: "contact", label: "N", source: "nfc", payload: { firstName: "N", source: "nfc", eventId: 4 } }, NOW, "c-nfc")!,
    );
    const back = parseStoredQueue(stored).find((it) => it.id === "c-nfc")!;
    expect(back).toMatchObject({ status: "pending", reviewed: true, source: "nfc" });
  });
});

describe("a retry never turns a capture waiting for review back into work to send", () => {
  it("retryOwnedItem leaves a migrated draft and a read card exactly as they are; nothing is sent afterwards", async () => {
    let q = parseStoredQueue(LEGACY_QUEUE_433616B).filter((it) => it.id !== MANUAL_ID);
    q = enqueueItem(q, { kind: "scan", label: "Card", source: "card", scanId: 7, extracted: { firstName: "Read" } }, A, NOW, "s-read", "review")!;
    for (const id of [...DRAFT_IDS, "s-read"]) {
      expect(retryOwnedItem(q, id, A), id).toBe(q);
      expect(q.find((it) => it.id === id)?.status, id).toBe("review");
    }
    const { api, calls } = server();
    q = await sync(q, api);
    expect(calls).toEqual([]);
    expect(q.every((it) => it.status === "review")).toBe(true);
  });

  it("a failed contact a person saved is still retried", () => {
    const saved = enqueueItem([], { kind: "contact", label: "c", source: "qr", payload: { firstName: "c" } }, A, NOW, "c1")!;
    const failed = saved.map((it) => ({ ...it, status: "failed" as const, lastError: "x" }));
    expect(retryOwnedItem(failed, "c1", A)[0]).toMatchObject({ status: "pending", reviewed: true, lastError: undefined });
  });
});

describe("the event of a capture reviewed later is the event it was captured at", () => {
  it("a queued contact: its payload's event, null ('no event') included", () => {
    expect(reviewEventId({ kind: "contact", eventId: 5, payload: { eventId: null } })).toBeNull();
    expect(reviewEventId({ kind: "contact", eventId: null, payload: { eventId: 4 } })).toBe(4);
    expect(reviewEventId({ kind: "contact", eventId: 6, payload: { firstName: "x" } })).toBe(6);
    expect(reviewEventId({ kind: "contact", eventId: undefined, payload: undefined })).toBeNull();
  });

  it("a read card: its own event, null included", () => {
    expect(reviewEventId({ kind: "scan", eventId: 3, payload: undefined })).toBe(3);
    expect(reviewEventId({ kind: "scan", eventId: null, payload: undefined })).toBeNull();
    expect(reviewEventId({ kind: "scan", eventId: -1, payload: undefined })).toBeNull();
  });
});

describe("contactToExtracted — a queued contact as the review screen shows it", () => {
  it("maps every field the old builds queued, and only real text", () => {
    expect(
      contactToExtracted({
        firstName: "A", lastName: "B", arabicName: "ع", jobTitle: "J", contactCompany: "Co", email: "e@x.test", mobile: "1",
        officePhone: "2", website: "w.test", linkedin: "li", country: "AE", address: "Street", city: "Dubai", postalCode: "00000",
      }),
    ).toEqual({
      firstName: "A", lastName: "B", arabicName: "ع", jobTitle: "J", company: "Co", email: "e@x.test", mobile: "1",
      officePhone: "2", website: "w.test", linkedin: "li", country: "AE", address: "Street", city: "Dubai", postalCode: "00000",
    });
    expect(contactToExtracted({ firstName: null, lastName: "  ", email: undefined })).toEqual({});
    expect(contactToExtracted(undefined)).toEqual({});
  });
});
