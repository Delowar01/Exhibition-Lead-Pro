// contacts.cardImageUrl — what a contact may name as its captured card image.
//
// The field is read back by every client and requested by the mobile app WITH
// the session token, so it must never name another host. Exactly two forms are
// accepted on write (the same rule as ContactInput.cardImageUrl in the OpenAPI
// spec, which the request validation already applies to POST /contacts):
//
//   • the relative path of a scan image, `/api/scans/<id>/image` — no scheme,
//     no host, no query, no encoding; the scan must belong to the contact's own
//     tenant (checked by the caller with scanBelongsTo);
//   • an inline `data:image/(png|jpeg|webp);base64,…` image, the form the web
//     Scan page stores, no larger than the scan-image limit (10 MB decoded).
//
// Everything else is refused. Existing rows are not rewritten: a stored value
// of another shape stays as it is (clients must not request it with credentials).

import { MAX_SCAN_IMAGE_BYTES } from "./image-validation.js";

const SCAN_IMAGE_PATH = /^\/api\/scans\/([1-9][0-9]{0,9})\/image$/;
const DATA_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** Longest accepted prefix ("data:image/jpeg;base64," / "data:image/webp;base64,"). */
const DATA_PREFIX_MAX = "data:image/jpeg;base64,".length;
/** Largest id a scan can have (serial / int4). */
const MAX_SCAN_ID = 2_147_483_647;

/** Longest accepted value: the base64 form of the largest scan image, plus its prefix (matches the OpenAPI maxLength). */
export const MAX_CARD_IMAGE_URL_CHARS = DATA_PREFIX_MAX + 4 * Math.ceil(MAX_SCAN_IMAGE_BYTES / 3);

export type CardImageRef = { kind: "scan"; scanId: number } | { kind: "data" };

/**
 * Classify a cardImageUrl value. `null` = nothing to store (null / undefined);
 * "invalid" = refused; otherwise the accepted form.
 */
export function parseCardImageUrl(value: unknown): CardImageRef | null | "invalid" {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return "invalid";
  if (value.length > MAX_CARD_IMAGE_URL_CHARS) return "invalid";
  const scan = SCAN_IMAGE_PATH.exec(value);
  if (scan) {
    const scanId = Number(scan[1]);
    return Number.isSafeInteger(scanId) && scanId <= MAX_SCAN_ID ? { kind: "scan", scanId } : "invalid";
  }
  if (DATA_IMAGE.test(value)) return { kind: "data" };
  return "invalid";
}
