// GCS read streams — a failure that reaches the driver's stream BEFORE its consumer has attached (deterministic,
// fake client; complements the real-SDK child-process proof in b25-gcs-sdk-integrity.test.ts).
//
// Consumers attach late by design: FsStorageDriver.put (the migration copy) awaits its directory and temp-file
// system calls, routes/files.ts awaits its file-name lookup, between getStream() and their pipeline(). Until then
// the only 'error' listener on the driver's stream was the internal one of rs.pipe(out), which re-emits an error
// nobody else listens to: an SDK end-of-download checksum failure (CONTENT_DOWNLOAD_MISMATCH) on a small object, or
// any provider error after the first byte, terminated the process (migrate-storage --copy died without a summary;
// the API process could die the same way). Each case below captures uncaught exceptions for its duration and
// requires none, then requires that the consumer attaching afterwards still receives the error and never a clean end.
import { PassThrough, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, it } from "vitest";
import { GcsStorageDriver, mapGcsError } from "../src/storage/gcs-driver.js";
import { StorageError, describeError } from "../src/storage/contract.js";

let streams: PassThrough[];
function fakeClient(size = "4") {
  streams = [];
  return {
    bucket: () => ({
      file: () => ({
        getMetadata: async () => [{ size, contentType: "text/csv", generation: "1760000000000001", metadata: {} }],
        createReadStream: () => {
          const rs = new PassThrough();
          streams.push(rs);
          return rs;
        },
      }),
    }),
  } as unknown as ConstructorParameters<typeof GcsStorageDriver>[0];
}
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r)); };
const sdkError = (code: string | number, message = "provider failure") => Object.assign(new Error(message), { code });

/** Runs `fn` with uncaught exceptions captured instead of reported; returns what escaped. */
async function uncaughtDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const escaped: unknown[] = [];
  const saved = process.rawListeners("uncaughtException") as Array<(err: Error) => void>;
  process.removeAllListeners("uncaughtException");
  const capture = (err: unknown) => void escaped.push(err);
  process.on("uncaughtException", capture);
  try {
    await fn();
    await settle();
  } finally {
    process.removeListener("uncaughtException", capture);
    for (const l of saved) process.on("uncaughtException", l);
  }
  return escaped;
}

/** The consumer that attaches late: what it receives (bytes, a clean end reaching its write side, the error). */
async function consume(out: NodeJS.ReadableStream & { destroyed: boolean }) {
  let bytes = 0;
  let finished = false;
  const sink = new Writable({ write(c, _e, cb) { bytes += c.length; cb(); }, final(cb) { finished = true; cb(); } });
  try {
    await pipeline(out as never, sink);
    return { bytes, finished, error: null as StorageError | null };
  } catch (err) {
    return { bytes, finished, error: err as StorageError };
  }
}

async function open(size?: string) {
  const driver = new GcsStorageDriver(fakeClient(size), "fake-bucket");
  return (await driver.getStream("tenants/1/exports/row", { maxBytes: 1024 })).stream;
}

describe("GCS read stream — failures before the consumer attaches are never thrown at the process", () => {
  it("SDK checksum failure after the whole body (CONTENT_DOWNLOAD_MISMATCH) before any consumer: nothing escapes; the late consumer receives STORAGE_INTEGRITY / PROVIDER_CHECKSUM_MISMATCH and no clean end", async () => {
    let out!: Awaited<ReturnType<typeof open>>;
    const escaped = await uncaughtDuring(async () => {
      out = await open();
      streams[0].emit("response", {});
      streams[0].write(Buffer.from("a,b\n")); // the whole (corrupted) body, buffered: nobody reads yet
      await settle();
      streams[0].destroy(sdkError("CONTENT_DOWNLOAD_MISMATCH", "The downloaded data did not match the data from the server."));
    });
    expect(escaped).toEqual([]);
    expect(out.destroyed).toBe(true);
    const seen = await consume(out);
    expect(seen.error).toBeInstanceOf(StorageError);
    expect(seen.error?.code).toBe("STORAGE_INTEGRITY");
    expect(seen.error?.reason).toBe("PROVIDER_CHECKSUM_MISMATCH");
    expect(seen.finished).toBe(false); // a failed download never reaches the consumer as a clean end
    expect(streams).toHaveLength(1); // delivered bytes: never re-opened
  });

  it("a provider error after the first byte (no re-open allowed) before any consumer: nothing escapes; the late consumer receives STORAGE_UNAVAILABLE", async () => {
    let out!: Awaited<ReturnType<typeof open>>;
    const escaped = await uncaughtDuring(async () => {
      out = await open();
      streams[0].emit("response", {});
      streams[0].write(Buffer.from("ab"));
      await settle();
      streams[0].destroy(sdkError("ECONNRESET"));
    });
    expect(escaped).toEqual([]);
    const seen = await consume(out);
    expect(seen.error?.code).toBe("STORAGE_UNAVAILABLE");
    expect(seen.finished).toBe(false);
    expect(streams).toHaveLength(1);
  });

  it("the maxBytes data-path refusal before any consumer: nothing escapes; the late consumer receives STORAGE_TOO_LARGE", async () => {
    let out!: Awaited<ReturnType<typeof open>>;
    const escaped = await uncaughtDuring(async () => {
      out = await open();
      streams[0].emit("response", {});
      streams[0].write(Buffer.alloc(2048, 1)); // metadata said 4 bytes, maxBytes 1024
    });
    expect(escaped).toEqual([]);
    const seen = await consume(out);
    expect(seen.error?.code).toBe("STORAGE_TOO_LARGE");
    expect(seen.finished).toBe(false);
  });

  it("a consumer attached BEFORE the checksum failure receives the bytes, then the error — never a clean end", async () => {
    const out = await open();
    const pending = consume(out);
    streams[0].emit("response", {});
    streams[0].write(Buffer.from("a,b\n"));
    await settle();
    streams[0].destroy(sdkError("CONTENT_DOWNLOAD_MISMATCH"));
    const seen = await pending;
    expect(seen.bytes).toBe(4);
    expect(seen.error?.code).toBe("STORAGE_INTEGRITY");
    expect(seen.finished).toBe(false);
  });

  it("a healthy download is unchanged: exact bytes and a clean end", async () => {
    const out = await open();
    const pending = consume(out);
    streams[0].emit("response", {});
    streams[0].end(Buffer.from("abcd"));
    const seen = await pending;
    expect(seen).toEqual({ bytes: 4, finished: true, error: null });
  });

  it("Correction 9 unchanged: a consumer close before the response still defers the SDK stream's destroy until the response was handed over", async () => {
    const escaped = await uncaughtDuring(async () => {
      const out = await open();
      out.destroy();
      await new Promise<void>((r) => process.nextTick(r));
      expect(streams[0].destroyed).toBe(false);
      streams[0].emit("response", {});
      expect(streams[0].destroyed).toBe(false);
      await settle();
      expect(streams[0].destroyed).toBe(true);
    });
    expect(escaped).toEqual([]);
    expect(streams).toHaveLength(1);
  });
});

describe("mapGcsError — the SDK's download checksum failure is an integrity failure, not an outage", () => {
  it("CONTENT_DOWNLOAD_MISMATCH → STORAGE_INTEGRITY / PROVIDER_CHECKSUM_MISMATCH, not retryable, cause summarized without its message", () => {
    const err = mapGcsError(sdkError("CONTENT_DOWNLOAD_MISMATCH", "The downloaded data did not match the data from the server. gs://secret-bucket/object"));
    expect(err.code).toBe("STORAGE_INTEGRITY");
    expect(err.reason).toBe("PROVIDER_CHECKSUM_MISMATCH");
    expect(describeError(err).retryable).toBe(false);
    expect(JSON.stringify(err.causeInfo)).not.toContain("secret-bucket");
  });

  it("other provider errors map exactly as before", () => {
    expect(mapGcsError(sdkError(404)).code).toBe("STORAGE_NOT_FOUND");
    expect(mapGcsError(sdkError(503)).code).toBe("STORAGE_UNAVAILABLE");
    expect(mapGcsError(sdkError("ECONNRESET")).code).toBe("STORAGE_UNAVAILABLE");
    expect(mapGcsError(sdkError("MD5_NOT_AVAILABLE")).code).toBe("STORAGE_UNAVAILABLE");
    const kept = new StorageError("STORAGE_TOO_LARGE");
    expect(mapGcsError(kept)).toBe(kept);
  });
});
