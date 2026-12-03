// The review screen's online Save of a reviewed card — the only place a person's
// review becomes a contact while the device is online. Pure and framework-free
// (unit-tested in node): the screen passes the two API calls in and turns the
// outcome into what the user sees.
//
//   • A card from the review queue may already have been saved (an earlier Save
//     whose answer was lost, another device): its scan then names the contact,
//     and nothing is created a second time. The server refuses a second save of
//     the same scan as well (409 scan_already_saved), so a failed check does not
//     lead to a duplicate either.
//   • When the server no longer holds the card (its scan was deleted), the
//     reviewed details are NOT saved without the card image behind the user's
//     back: the outcome is "card-gone" and the screen asks.
//   • A lost connection or an ended session keeps the reviewed card on the
//     device instead of losing it with the screen.
import type { ContactInput, ExistingContactFound } from "@workspace/api-client-react";

import { alreadySavedContactId, answerWasLost, lostConnectionOrSession, scanReferenceGone } from "./api-failure";

export type ReviewSaveOutcome =
  /** Created. */
  | { kind: "saved"; contactId: number | null }
  /** This card is already saved as that contact: nothing was created. */
  | { kind: "already-saved"; contactId: number }
  /** No answer (or the session ended): keep the reviewed card on the device. */
  | { kind: "keep-offline"; answerLost: boolean }
  /** The server no longer holds this card: the user decides whether to save without its image. */
  | { kind: "card-gone" }
  /** A matching contact exists: the user decides (add to it, create separately). */
  | { kind: "existing-match"; match: ExistingContactFound }
  /** Refused for another reason (shown by the screen). */
  | { kind: "failed"; error: unknown };

export interface ReviewSaveApi {
  getScan: (id: number) => Promise<unknown>;
  createContact: (body: ContactInput) => Promise<unknown>;
}

function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function existingMatch(err: unknown): ExistingContactFound | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { status?: unknown; data?: unknown };
  const data = e.data as ExistingContactFound | null | undefined;
  return e.status === 409 && data && typeof data === "object" && data.code === "existing_contact_found" ? data : null;
}

/** The reviewed details without the card image — sent only after the user chose so. */
export function withoutCardImage(payload: ContactInput): ContactInput {
  return { ...payload, scanId: null, cardImageUrl: null };
}

/**
 * Save a reviewed card while online. `fromReviewQueue`: the card waited in the
 * offline queue for review (it may have been saved already).
 */
export async function saveReviewedOnline(
  payload: ContactInput,
  opts: { fromReviewQueue: boolean },
  api: ReviewSaveApi,
): Promise<ReviewSaveOutcome> {
  const scanId = positiveId(payload.scanId);
  if (opts.fromReviewQueue && scanId !== null) {
    try {
      const existing = (await api.getScan(scanId)) as { contactId?: unknown } | null;
      const linked = positiveId(existing?.contactId);
      if (linked !== null) return { kind: "already-saved", contactId: linked };
    } catch (err) {
      if (lostConnectionOrSession(err)) return { kind: "keep-offline", answerLost: answerWasLost(err) };
      if (scanReferenceGone(err)) return { kind: "card-gone" };
      // Anything else: the save is sent; the server itself refuses a second save of this card.
    }
  }
  try {
    const created = (await api.createContact(payload)) as { id?: unknown } | null;
    return { kind: "saved", contactId: positiveId(created?.id) };
  } catch (err) {
    if (lostConnectionOrSession(err)) return { kind: "keep-offline", answerLost: answerWasLost(err) };
    const saved = alreadySavedContactId(err);
    if (saved !== null) return { kind: "already-saved", contactId: saved };
    if (scanId !== null && scanReferenceGone(err)) return { kind: "card-gone" };
    const match = existingMatch(err);
    if (match) return { kind: "existing-match", match };
    return { kind: "failed", error: err };
  }
}
