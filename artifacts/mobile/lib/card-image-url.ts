/**
 * The captured card image of a contact, as the contact screen requests it.
 *
 * `contact.cardImageUrl` is a free-text field of the contact record: the API
 * stores whatever the creating client sent (this app sends
 * `/api/scans/<id>/image`; the web portal sends a `data:` URL; any tenant user
 * can send any text). The contact screen requests that image WITH the
 * session's bearer token (viewer, save to gallery, share). Appending such text
 * to the API origin is not safe: "@host/x" or ".host/x" turn
 * "https://<api-origin>" into a request to another host, which would then
 * receive the token.
 *
 * Only the API's own scan-image route, as a relative path, on the configured
 * API origin is therefore requested. Anything else yields null: no request at
 * all, with or without the token.
 *
 * Pure module (no React Native / Expo imports) so it is unit-tested.
 */

const SCAN_IMAGE_PATH = /^\/api\/scans\/[1-9][0-9]{0,15}\/image$/;

function parseApiOrigin(apiOrigin: string | null | undefined): URL | null {
  if (typeof apiOrigin !== "string" || apiOrigin.trim() === "") return null;
  try {
    const u = new URL(apiOrigin.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * The absolute URL to request for a contact's card image, or null when the
 * stored value is not the API's own scan-image route (nothing is requested then).
 */
export function trustedCardImageUrl(raw: unknown, apiOrigin: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  if (!SCAN_IMAGE_PATH.test(raw)) return null;
  const origin = parseApiOrigin(apiOrigin);
  if (!origin) return null;
  let url: URL;
  try {
    url = new URL(raw, origin.origin);
  } catch {
    return null;
  }
  // The request must go to exactly the API origin, with exactly the stored path.
  if (url.origin !== origin.origin || url.pathname !== raw || url.search !== "" || url.hash !== "") return null;
  return `${url.origin}${url.pathname}`;
}
