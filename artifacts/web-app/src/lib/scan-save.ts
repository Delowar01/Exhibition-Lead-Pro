// Saving a scanned card as a contact (admin Scan page).
//
// A card is saved once: POST /contacts answers 409 `scan_already_saved` when the
// scan already names a live contact (a second click, the browser's back button
// after a save, another device). The save is then complete — the page opens that
// contact instead of reporting a failure or creating a second one.
import { ApiError } from "@workspace/api-client-react";

/** The contact this card is already saved as, or null for any other outcome. */
export function scanAlreadySavedContactId(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const data = err.data as { code?: unknown; contact?: { id?: unknown } | null } | null | undefined;
  if (!data || data.code !== "scan_already_saved") return null;
  const id = data.contact?.id;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}
