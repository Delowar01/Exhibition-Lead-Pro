// A contact's card image as the portal may render it.
//
// contacts.cardImageUrl comes from the database, and older rows (or a value
// written before the API validated it) may name any host. The portal renders it
// only in the two forms the API now accepts on write:
//   • the relative path of the tenant's own scan image, `/api/scans/<id>/image`
//     (same origin: the portal and the API share one origin);
//   • an inline `data:image/(png|jpeg|webp);base64,…` image.
// Anything else renders nothing — no request to another host, no tracking pixel,
// no `javascript:` or other scheme reaching an <img>.

const SCAN_IMAGE_PATH = /^\/api\/scans\/[1-9][0-9]{0,9}\/image$/;
const DATA_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** Same cap as the API (10 MB decoded image, base64, plus the data-URL prefix). */
const MAX_CHARS = "data:image/jpeg;base64,".length + 4 * Math.ceil((10 * 1024 * 1024) / 3);

export function safeCardImageSrc(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CHARS) return undefined;
  if (SCAN_IMAGE_PATH.test(value) || DATA_IMAGE.test(value)) return value;
  return undefined;
}
