import { describe, expect, it } from "vitest";
import { ApiError } from "@workspace/api-client-react";

import { scanAlreadySavedContactId } from "./scan-save";

function apiError(status: number, data: unknown) {
  return new ApiError(new Response(null, { status }), data, { method: "POST", url: "/api/contacts" });
}

describe("scanAlreadySavedContactId", () => {
  it("names the contact a 409 scan_already_saved points at", () => {
    expect(scanAlreadySavedContactId(apiError(409, { code: "scan_already_saved", message: "x", contact: { id: 42 } }))).toBe(42);
  });

  it("is null for the duplicate prompt and every other failure", () => {
    expect(scanAlreadySavedContactId(apiError(409, { code: "existing_contact_found", contact: { id: 42 } }))).toBeNull();
    expect(scanAlreadySavedContactId(apiError(400, { code: "scan_already_saved", contact: { id: 42 } }))).toBeNull();
    expect(scanAlreadySavedContactId(apiError(409, { code: "scan_already_saved", contact: { id: "42" } }))).toBeNull();
    expect(scanAlreadySavedContactId(apiError(409, { code: "scan_already_saved", contact: { id: 0 } }))).toBeNull();
    expect(scanAlreadySavedContactId(apiError(409, null))).toBeNull();
    expect(scanAlreadySavedContactId(new Error("network"))).toBeNull();
    expect(scanAlreadySavedContactId({ status: 409, data: { code: "scan_already_saved", contact: { id: 42 } } })).toBeNull();
  });
});
