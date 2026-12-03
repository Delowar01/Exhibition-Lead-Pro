// =============================================================================
// Batch 25 — TEMPORARY legacy / migration driver over the existing Google Cloud
// Storage bucket. It exists so that (1) the hosted stack can run the new code
// with reads unchanged, (2) legacy objects can be served through the central
// boundary while they are being migrated, and (3) the migration script can
// copy and verify them. It is scheduled for removal in a later correction
// once every referenced object has been migrated and verified.
//
// Keys accepted:
//   gs://<bucket>/<object>   a legacy location (documents/exports under
//                            PRIVATE_OBJECT_DIR/uploads/<id>, scans/<cid>/<id>.jpg,
//                            branding/<cid>/<hex>.<ext>)
//   tenants/… / health/…     a canonical key inside the configured bucket
// Nothing here mints signed URLs any more: every read is streamed through the
// API after the normal authorization checks.
//
// B25 Correction 6 — generation invariant: a successful put ALWAYS returns the
// generation it created (recovered through a HEAD that also proves the
// ownership marker when the write stream does not expose it), and the public
// delete REFUSES to run without an exact generation precondition. No code path
// can issue a bare provider delete.
//
// B25 Correction 7 — a generation is an OPAQUE DECIMAL STRING. The provider
// reports a 64-bit integer as a decimal string; JavaScript numbers are exact
// only up to 2^53 − 1, so the value is never parsed, coerced, rounded or
// converted to a number anywhere: it travels verbatim from the provider's
// metadata (FileMetadata.generation → ObjectHead / PutResult) to the delete
// precondition (`ifGenerationMatch: opts.ifGeneration`). The create-only
// precondition `ifGenerationMatch: 0` is the sole numeric value in this file.
// =============================================================================
import { randomBytes, randomUUID } from "node:crypto";
import { PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CRC32C, Storage, type File, type StorageOptions } from "@google-cloud/storage";
import { StorageError, readAll, type DeleteOptions, type GetOptions, type ObjectHead, type ObjectStream, type PutOptions, type PutResult, type StorageDriver } from "./contract.js";
import { HashingLimiter, assertBeforeDeadline, mapAbort, putSignal, toReadable, verifyExpected } from "./hashing.js";
import { assertValidStorageKey, healthKey } from "./keys.js";

export interface GcsLocation {
  bucket: string;
  object: string;
}

export function parseGsUri(uri: string): GcsLocation | null {
  const m = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) return null;
  if (m[2].includes("..") || m[2].startsWith("/") || m[2].includes("\0")) return null;
  return { bucket: m[1], object: m[2] };
}

function gcsStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === "number" ? code : null;
}

/** Custom-metadata key carrying the inventory row id (durable ownership marker, B25 Correction 3). */
export const OWNER_METADATA_KEY = "lcp-object-id";

/** A GCS object generation exactly as the JSON API reports it: a canonical decimal string (a positive 64-bit integer; most real values exceed Number.MAX_SAFE_INTEGER). */
const CANONICAL_GENERATION = /^[1-9]\d*$/;

/**
 * The generation carried by provider metadata, as the exact string — or null
 * when nothing exact is available (the caller then recovers it through HEAD or
 * fails closed). B25 Correction 7: the SDK types the field as string | number;
 * a number is accepted only while it is still exact (a safe integer, rendered
 * as its decimal text) — a larger number has already lost precision and is
 * never stringified into a wrong generation.
 */
function generationOf(metadata: unknown): string | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const g = (metadata as { generation?: unknown }).generation;
  if (typeof g === "string") return CANONICAL_GENERATION.test(g) ? g : null;
  if (typeof g === "number" && Number.isSafeInteger(g) && g > 0) return String(g);
  return null;
}

/** The provider's crc32c of a stored object (base64, as the JSON API reports it), or null when none is reported. */
function crc32cOf(metadata: unknown): string | null {
  const c = (metadata as { crc32c?: unknown } | null | undefined)?.crc32c;
  return typeof c === "string" && c.length > 0 ? c : null;
}

/** B25 Correction 9 — read-stream re-open budget (attempts in total) and the linear delay between attempts. */
const READ_ATTEMPTS = 3;
const READ_RETRY_DELAY_MS = 200;
const TRANSIENT_READ_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "ENOTFOUND"]);
/** A provider response or transport failure that a fresh request may not repeat (the SDK's own retryable set, minus anything after the first byte). */
function isTransientReadError(err: unknown): boolean {
  const status = gcsStatus(err);
  if (status !== null) return status === 408 || status === 429 || (status >= 500 && status <= 599);
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && TRANSIENT_READ_CODES.has(code);
}

export function mapGcsError(err: unknown): StorageError {
  if (err instanceof StorageError) return err;
  // The SDK's end-of-download validation (crc32c / md5 against the provider's x-goog-hash) failed: the bytes
  // received are not the stored object. An integrity failure, not an outage — never reported as retryable.
  if ((err as { code?: unknown } | null)?.code === "CONTENT_DOWNLOAD_MISMATCH") return new StorageError("STORAGE_INTEGRITY", undefined, err, "PROVIDER_CHECKSUM_MISMATCH");
  const status = gcsStatus(err);
  if (status === 404) return new StorageError("STORAGE_NOT_FOUND", undefined, err);
  return new StorageError("STORAGE_UNAVAILABLE", undefined, err);
}

export class GcsStorageDriver implements StorageDriver {
  readonly kind = "gcs" as const;

  /**
   * B25 Correction 9 — object READ STREAMS go through a client whose SDK auto-retry is OFF. The SDK's
   * streamed GET retries a retryable provider response (5xx) by destroying its in-flight request stream
   * and issuing a new one, while its transport layer then pipes the first response into that destroyed
   * stream; on Node >= 23 node's pipeline() throws ERR_STREAM_UNABLE_TO_PIPE inside a promise callback
   * nobody owns and the process terminates (reproduced with the eb2edb0 driver and with the deferred-
   * close fix alike: a single 500 on a media read is enough). Without SDK auto-retry a 5xx reaches the
   * driver as an ordinary stream error; getStream re-opens the stream itself, bounded and only while no
   * byte has been delivered (READ_ATTEMPTS), so transient provider errors keep the former resilience.
   * Metadata, uploads, deletes and the readiness probe keep the SDK's retries (non-stream request
   * paths). The read client reuses the primary client's credentials and endpoint; it is not a second
   * credential or configuration source.
   */
  private readonly readClient: Storage;

  constructor(
    private readonly client: Storage,
    private readonly defaultBucket: string,
    private readonly probeTimeoutMs = 2000,
  ) {
    if (!defaultBucket) throw new Error("GCS driver requires a bucket");
    // A real SDK client gets a no-auto-retry twin for reads; a test double (no SDK retry layer inside) is
    // used as it is, so the existing fake-client tests keep observing every read through the double.
    this.readClient =
      client instanceof Storage
        ? new Storage({
            authClient: client.authClient as StorageOptions["authClient"],
            projectId: client.projectId,
            apiEndpoint: client.apiEndpoint,
            universeDomain: client.universeDomain,
            useAuthWithCustomEndpoint: client.useAuthWithCustomEndpoint,
            retryOptions: { autoRetry: false },
          })
        : client;
  }

  private file(key: string, client: Storage = this.client): File {
    const gs = parseGsUri(key);
    if (gs) return client.bucket(gs.bucket).file(gs.object);
    assertValidStorageKey(key);
    return client.bucket(this.defaultBucket).file(key);
  }

  async put(key: string, source: Readable | Buffer, opts: PutOptions & { allowOverwrite?: boolean }): Promise<PutResult> {
    const f = this.file(key);
    const limiter = new HashingLimiter(opts.maxBytes);
    // B25 Correction 1: a no-overwrite write is published with the atomic
    // generation precondition `ifGenerationMatch: 0` (the object must not exist
    // at commit time) instead of an exists() check followed by an unconditional
    // write. A precondition failure (412) means NOTHING of ours was stored.
    //
    // B25 Correction 2 — generation-safe cleanup: a failed write NEVER deletes
    // by key. We cannot prove which generation (if any) a failed stream left
    // behind — a 412, a transport error, a source-stream abort or a response
    // lost after the server committed all look alike from here — and the key
    // may hold a pre-existing or concurrently committed object. The inventory
    // row that owns the key settles it (its key is attempt-unique), never the
    // driver. Only a write we KNOW succeeded (generation in hand) may remove
    // its own generation again (integrity failure below).
    const preconditionOpts = opts.allowOverwrite ? undefined : { ifGenerationMatch: 0 };
    // B25 Correction 3 — every publication is bounded: never start past the
    // deadline, never run longer than the put time bound (an aborted upload is
    // an AMBIGUOUS outcome handled by the ownership rules, never by a bare
    // delete), and carry the durable ownership marker as object metadata.
    assertBeforeDeadline(opts.publishDeadline);
    const signal = putSignal(opts.timeoutMs);
    const customMetadata = opts.owner ? { [OWNER_METADATA_KEY]: opts.owner } : undefined;
    // Upload integrity is checked HERE, not by the SDK (`validation: false`): on a checksum mismatch the SDK's own
    // validation deletes the object through a File that carries no generation — a bare delete, which no code path
    // may issue (Correction 6). The driver computes the crc32c of exactly the bytes it sends and compares it with
    // the provider's crc32c of the stored object; a mismatch removes this write's own generation only.
    const crc = new CRC32C();
    const crcTap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        crc.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(
        toReadable(source),
        limiter,
        crcTap,
        f.createWriteStream({ contentType: opts.contentType, resumable: false, validation: false, metadata: { cacheControl: "private, max-age=0", ...(customMetadata ? { metadata: customMetadata } : {}) }, ...(preconditionOpts ? { preconditionOpts } : {}) }),
        signal ? { signal } : {},
      );
    } catch (err) {
      if (gcsStatus(err) === 412) throw new StorageError("STORAGE_CONFLICT", undefined, err);
      throw mapAbort(err) ?? mapGcsError(err);
    }
    // B25 Correction 6 — the generation is mandatory. The write stream normally
    // exposes it; when it does not (the SDK contract makes it optional) it is
    // recovered through a bounded HEAD that must also show this write's
    // ownership marker. Nothing provable → fail closed: the put is NOT reported
    // as a completed copy, nothing is deleted, and the owning inventory row
    // (publication-uncertain since before the request) keeps the location
    // discoverable for the sweep's marker + generation cleanup.
    let generation = generationOf(f.metadata);
    // The stored object's checksum comes from the same provider record that proved the generation: the upload
    // response, or the HEAD that recovered the generation.
    let storedCrc32c = generation ? crc32cOf(f.metadata) : null;
    if (!generation) ({ generation, crc32c: storedCrc32c } = await this.proveWrittenObject(key, opts.owner));
    const result: PutResult = { sizeBytes: limiter.size, sha256: limiter.sha256, generation };
    try {
      // Fail closed, like the SDK's own validation did: a write whose stored checksum is not reported is UNPROVEN
      // (the provider reports a crc32c for every object it stores), and a reported checksum must match the crc32c
      // of exactly the bytes sent. Either way only this write's own, proven generation is removed below.
      if (storedCrc32c === null) throw new StorageError("STORAGE_INTEGRITY", "the provider reported no checksum for the stored object", undefined, "UPLOAD_CHECKSUM_UNPROVEN");
      if (storedCrc32c !== crc.toString()) throw new StorageError("STORAGE_INTEGRITY", "the stored object's checksum disagrees with the bytes sent", undefined, "UPLOAD_CHECKSUM_MISMATCH");
      verifyExpected(result, opts);
    } catch (err) {
      // Our own generation only — never a bare delete.
      await this.delete(key, { ifGeneration: generation }).catch(() => undefined);
      throw err;
    }
    return result;
  }

  /** HEAD after a write whose stream reported no generation: the object must exist, carry the expected marker and report a generation (its crc32c is returned with it). */
  private async proveWrittenObject(key: string, expectedOwner: string | undefined): Promise<{ generation: string; crc32c: string | null }> {
    let timer: NodeJS.Timeout | undefined;
    let head: ObjectHead | null;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StorageError("STORAGE_UNAVAILABLE", "written object could not be observed in time", undefined, "GENERATION_UNPROVEN")), Math.max(this.probeTimeoutMs, 5000));
      });
      head = await Promise.race([this.head(key), timeout]);
    } catch (err) {
      throw err instanceof StorageError && err.reason ? err : new StorageError("STORAGE_UNAVAILABLE", "written object could not be observed", err, "GENERATION_UNPROVEN");
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!head) throw new StorageError("STORAGE_UNAVAILABLE", "written object is not observable", undefined, "GENERATION_UNPROVEN");
    if (expectedOwner !== undefined && head.owner !== expectedOwner) throw new StorageError("STORAGE_UNAVAILABLE", "written object does not carry this write's ownership marker", undefined, "OWNERSHIP_UNPROVEN");
    if (!head.generation) throw new StorageError("STORAGE_UNAVAILABLE", "provider reported no generation for the written object", undefined, "GENERATION_UNPROVEN");
    return { generation: head.generation, crc32c: head.crc32c ?? null };
  }

  async getStream(key: string, opts: GetOptions = {}): Promise<ObjectStream> {
    const head = await this.head(key);
    if (!head) throw new StorageError("STORAGE_NOT_FOUND");
    if (opts.maxBytes !== undefined && head.sizeBytes !== null && head.sizeBytes > opts.maxBytes) throw new StorageError("STORAGE_TOO_LARGE");
    const out = new PassThrough();
    // The returned stream can fail BEFORE its consumer has attached: FsStorageDriver.put (the migration copy)
    // awaits its directory and temp-file system calls, routes/files.ts awaits its file-name lookup, between
    // getStream() and their pipeline(). Until then the only 'error' listener on `out` is the internal one of
    // rs.pipe(out), which unpipes and RE-EMITS an error no one else listens to — an uncaught exception that
    // terminates the process (an SDK end-of-download checksum failure, CONTENT_DOWNLOAD_MISMATCH, on an object
    // small enough to arrive in full meanwhile is enough). The error is never lost: `out` is destroyed with it
    // (out.errored) and every consumer — pipeline(), finished(), async iteration — receives it whenever it
    // attaches; this listener only keeps it from becoming the process's. It changes nothing else: no end, no
    // destroy, no re-open timing. A failed validation never ends `out` (the SDK ends its stream only after the
    // validation passed), so nothing downstream can publish or complete a corrupted download.
    out.on("error", () => undefined);
    let emitted = 0;
    let attempt = 0;
    let stopRequested = false;
    let responded = false;
    let current: Readable | null = null;
    let retryTimer: NodeJS.Timeout | null = null;
    // B25 Correction 9 — never destroy the SDK's read stream before its HTTP response has been handed
    // to it. The SDK pipes the response into that stream synchronously from its own 'response'
    // handler; on Node >= 23 node's pipeline() throws ERR_STREAM_UNABLE_TO_PIPE for a destination that
    // is already destroyed, inside an event handler nobody can catch, and the process terminates
    // (observed on the hosted API: a HEAD request opened the object and closed the stream before the
    // provider answered — run 37930815158). A consumer close that arrives before the response is
    // remembered and applied once the response has been piped (next macrotask): the pipeline's own
    // teardown then aborts the transfer. After the response (or an error) a close destroys at once.
    const stopSource = () => {
      if (current && !current.destroyed) current.destroy();
    };
    const requestStop = () => {
      stopRequested = true;
      // a re-open still waiting in its back-off is cancelled: a consumer that left gets no further request
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (responded) stopSource();
    };
    const start = () => {
      retryTimer = null;
      // re-checked at the start of EVERY attempt: a delayed callback never opens a request for a consumer
      // that is gone (destroy() is observable synchronously, its 'close' handler only afterwards)
      if (stopRequested || out.destroyed) return;
      attempt += 1;
      responded = false;
      const rs = this.file(key, this.readClient).createReadStream(); // no SDK auto-retry on the streamed GET (see readClient)
      current = rs;
      rs.once("response", () => {
        responded = true;
        if (stopRequested) setImmediate(stopSource);
      });
      rs.on("error", (err) => {
        responded = true;
        // Bounded re-open on a transient provider error, only while nothing has been delivered and the
        // consumer is still there (replaces the SDK's own stream retry, which is what crashes).
        if (emitted === 0 && !stopRequested && !out.destroyed && attempt < READ_ATTEMPTS && isTransientReadError(err)) {
          rs.unpipe(out);
          retryTimer = setTimeout(start, READ_RETRY_DELAY_MS * attempt);
          return;
        }
        if (!out.destroyed) out.destroy(mapGcsError(err));
      });
      rs.on("data", (chunk: Buffer) => {
        emitted += chunk.length;
        if (opts.maxBytes !== undefined && emitted > opts.maxBytes) {
          requestStop();
          if (!out.destroyed) out.destroy(new StorageError("STORAGE_TOO_LARGE"));
        }
      });
      rs.pipe(out);
    };
    out.on("close", requestStop);
    start();
    return { stream: out, sizeBytes: head.sizeBytes, contentType: head.contentType };
  }

  async head(key: string): Promise<ObjectHead | null> {
    const f = this.file(key);
    try {
      const [meta] = await f.getMetadata();
      const size = meta.size === undefined ? null : Number(meta.size);
      const custom = (meta as { metadata?: Record<string, unknown> }).metadata;
      const owner = custom && typeof custom[OWNER_METADATA_KEY] === "string" ? (custom[OWNER_METADATA_KEY] as string) : null;
      return { sizeBytes: Number.isFinite(size as number) ? (size as number) : null, contentType: (meta.contentType as string | undefined) ?? null, generation: generationOf(meta), owner, crc32c: crc32cOf(meta) };
    } catch (err) {
      if (gcsStatus(err) === 404) return null;
      throw mapGcsError(err);
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      const [exists] = await this.file(key).exists();
      return exists;
    } catch (err) {
      throw mapGcsError(err);
    }
  }

  /**
   * Delete ONLY the exact generation named by the caller (B25 Correction 6):
   * without one the provider is never contacted. Every caller proves the
   * generation first (its own put result, or a HEAD that showed the ownership
   * marker); there is no bare-key delete anywhere.
   *
   * B25 Correction 7: the generation is passed to the SDK VERBATIM as the
   * caller's string. A value that is not a canonical decimal string (or not a
   * string at all) fails closed before the provider is contacted — it is never
   * parsed into a number, which would silently round every generation above
   * Number.MAX_SAFE_INTEGER onto a neighbouring one.
   */
  async delete(key: string, opts: DeleteOptions = {}): Promise<void> {
    if (opts.ifGeneration === undefined) throw new StorageError("STORAGE_UNAVAILABLE", "a GCS delete requires the exact generation to remove", undefined, "GENERATION_REQUIRED");
    if (typeof opts.ifGeneration !== "string" || !CANONICAL_GENERATION.test(opts.ifGeneration)) throw new StorageError("STORAGE_UNAVAILABLE", "a GCS delete requires a canonical decimal generation string", undefined, "GENERATION_INVALID");
    try {
      await this.file(key).delete({ ignoreNotFound: true, ifGenerationMatch: opts.ifGeneration });
    } catch (err) {
      // Precondition failed: the object at this key is a DIFFERENT generation —
      // not ours to remove. Report it; never fall back to an unconditional delete.
      if (gcsStatus(err) === 412) throw new StorageError("STORAGE_CONFLICT", "object generation changed", err, "GENERATION_MISMATCH");
      if (gcsStatus(err) === 404) return;
      throw mapGcsError(err);
    }
  }

  /**
   * Least-privilege reachability probe (unchanged from the pre-B25 readiness
   * check): a single-object LIST, which a bucket-scoped Storage Object Admin
   * grant permits; bucket metadata is deliberately never requested.
   */
  async probe(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StorageError("STORAGE_UNAVAILABLE", "storage probe timed out")), this.probeTimeoutMs);
      });
      const probe = this.client.bucket(this.defaultBucket).getFiles({ maxResults: 1, prefix: ".private/", autoPaginate: false });
      await Promise.race([probe, timeout]);
    } catch (err) {
      throw mapGcsError(err);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Write/read/delete probe under the health namespace (used only by explicit
   * verification tooling, never by readiness). B25 Correction 6: the health
   * object is removed only at the generation its own put returned; a put that
   * cannot prove its generation fails before the read and leaves the object
   * for explicit health-namespace cleanup — never a bare delete.
   */
  async roundTripProbe(): Promise<void> {
    const key = healthKey(`probe-${randomUUID()}`);
    const payload = randomBytes(512);
    const written = await this.put(key, payload, { contentType: "application/octet-stream", maxBytes: 512 });
    try {
      const { stream } = await this.getStream(key, { maxBytes: 512 });
      const back = await readAll(stream, 512);
      if (!back.equals(payload)) throw new StorageError("STORAGE_INTEGRITY");
    } finally {
      if (written.generation) await this.delete(key, { ifGeneration: written.generation }).catch(() => undefined);
    }
  }
}
