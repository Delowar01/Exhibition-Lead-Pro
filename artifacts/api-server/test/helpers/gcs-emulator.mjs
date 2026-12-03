// LOCAL ONLY: a minimal stand-in for the GCS JSON/media API (no credentials, loopback only) with
// controllable behaviour selected by substrings of the object name:
//   "late"       media response headers delayed (EMU_DELAY_MS, default 400 ms); "verylate" = 2500 ms
//   "slowbody"   body in 8 KiB chunks every 20 ms (a teardown mid-body is observable as an aborted response)
//   "midfail"    EVERY attempt: headers + 4 KiB, then the socket is dropped (provider failure mid-body)
//   "badsha"     the last byte differs from the registered digest (integrity mismatch)
//   "err500"     EVERY media attempt answers 500 (provider error before the response is usable)
//   "flaky"      the FIRST media attempt answers 500, later attempts succeed (SDK retry ordering)
//   "lies"       metadata reports size 1024 while 200 KiB are served (metadata cannot be trusted for limits)
//   "meta404"    metadata answers 404 (object absent)
//   "media404"   metadata ok, media answers 404
//   "hashed"     the media response carries x-goog-hash (crc32c + md5 of the stored bytes) and
//                x-goog-stored-content-encoding: identity, as the real provider does, so the SDK runs its own
//                end-of-download validation (without these headers the SDK skips it, as for every other behaviour)
//   "sdkcorrupt" "hashed", but the served last byte differs (same size): the SDK's validation fails with
//                CONTENT_DOWNLOAD_MISMATCH after the whole body has been delivered
//   "small"      the object is 300 bytes of 0x09 (fits in the stream buffers: the download, and its validation,
//                complete without any consumer reading)
//   "large"      the object is 1 MiB of 0x05 (far larger than the stream buffers)
//   "holdmeta"   the metadata answer is held until GET /__emu/release?name=<object name> (ordering proofs)
// Uploads (POST .../upload/storage/v1/b/<bucket>/o?uploadType=multipart, the SDK's simple upload) are stored and
// answered with the object resource (generation, size, crc32c, md5Hash, custom metadata); ifGenerationMatch=0 is
// honoured (412 when the name exists). "uploadcorrupt": the answer reports the crc32c of DIFFERENT bytes (the stored
// object disagrees with what was sent); "uploadnocrc": the answer reports no crc32c at all. DELETE .../b/<bucket>/o/<name> honours ifGenerationMatch (412 on another
// generation) and records the precondition it received — or null for a bare delete.
// GET /__emu/stats reports, per object name: media attempts (with the status answered), responses aborted
// before their end (the client tore the transfer down), completed responses, and open connections.
import http from "node:http";
import { createHash } from "node:crypto";
import { CRC32C } from "@google-cloud/storage";
const PORT = Number(process.env.EMU_PORT || 4443);
const bytes = Buffer.alloc(200 * 1024, 7);
const smallBytes = Buffer.alloc(300, 9);
const largeBytes = Buffer.alloc(1024 * 1024, 5);
const stored = (name) => (name.includes("small") ? smallBytes : name.includes("large") ? largeBytes : bytes);
const sha = createHash("sha256").update(bytes).digest("hex");
const crc32cOf = (b) => { const c = new CRC32C(); c.update(b); return c.toString(); };
const md5Of = (b) => createHash("md5").update(b).digest("base64");
const held = new Map(); // object name -> answers of held metadata requests ("holdmeta")
const meta = (name) => ({ name, bucket: "fake-bucket", size: name.includes("lies") ? "1024" : String(stored(name).length), contentType: "application/pdf", generation: "1760000000000001", metageneration: "1", metadata: { "lcp-object-id": process.env.EMU_ROW_ID || "row" } });
const log = (...a) => process.stderr.write(`[emu] ${a.join(" ")}\n`);
const stats = { media: {}, aborted: {}, completed: {}, metadata: {}, open: 0, uploads: {}, deletes: {} };
const uploaded = new Map(); // object name -> { bytes, generation, contentType, metadata }
let uploadGeneration = 1760000000000100n;
const push = (m, k, v) => { (m[k] = m[k] || []).push(v); };
function multipartParts(body, contentType) {
  const boundary = /boundary=([^;]+)/.exec(contentType || "")?.[1]?.replace(/^"|"$/g, "");
  if (!boundary) return [];
  const delim = Buffer.from(`--${boundary}`);
  const parts = [];
  let at = body.indexOf(delim);
  while (at !== -1) {
    const next = body.indexOf(delim, at + delim.length);
    if (next === -1) break;
    const part = body.subarray(at + delim.length, next);
    const head = part.indexOf("\r\n\r\n");
    let data = part.subarray(head + 4);
    if (data.length >= 2 && data[data.length - 2] === 13 && data[data.length - 1] === 10) data = data.subarray(0, data.length - 2);
    parts.push(data);
    at = next;
  }
  return parts;
}
const bump = (m, k) => { m[k] = (m[k] || 0) + 1; };
const attempts = (name) => (stats.media[name] = stats.media[name] || []);
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  log(req.method, u.pathname, u.search, req.headers.range ? `range=${req.headers.range}` : "");
  if (u.pathname === "/__emu/stats") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(stats)); }
  if (u.pathname === "/__emu/release") {
    const name = u.searchParams.get("name") || "";
    const waiting = held.get(name) || [];
    held.delete(name);
    waiting.forEach((go) => go());
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ released: waiting.length }));
  }
  // simple (multipart) upload
  const up = u.pathname.match(/^\/upload(\/storage\/v1)?\/b\/([^/]+)\/o\/?$/);
  if (req.method === "POST" && up) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const name = u.searchParams.get("name") || "";
      const ifGen = u.searchParams.get("ifGenerationMatch");
      push(stats.uploads, name, { ifGenerationMatch: ifGen });
      if (ifGen === "0" && uploaded.has(name)) { res.writeHead(412, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: 412, message: "Precondition Failed" } })); }
      const [metaPart, media = Buffer.alloc(0)] = multipartParts(Buffer.concat(chunks), req.headers["content-type"]);
      let resource = {};
      try { resource = JSON.parse(String(metaPart || "{}")); } catch { /* ignore */ }
      const generation = String(++uploadGeneration);
      const o = { bytes: Buffer.from(media), generation, contentType: resource.contentType || "application/octet-stream", metadata: resource.metadata || {} };
      uploaded.set(name, o);
      const reported = name.includes("uploadnocrc") ? {} : { crc32c: name.includes("uploadcorrupt") ? crc32cOf(Buffer.concat([o.bytes, Buffer.from("x")])) : crc32cOf(o.bytes) };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ kind: "storage#object", name, bucket: up[2], generation, metageneration: "1", size: String(o.bytes.length), contentType: o.contentType, ...reported, md5Hash: md5Of(o.bytes), metadata: o.metadata }));
    });
    return;
  }
  // bucket listing (the readiness probe lists one object under a prefix)
  if (req.method === "GET" && /^(\/storage\/v1)?\/b\/[^/]+\/o\/?$/.test(u.pathname)) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ kind: "storage#objects", items: [] })); }
  // The SDK addresses a custom endpoint as <endpoint>/b/<bucket>/o/<name> (metadata and ?alt=media) and the
  // public API as /storage/v1/... or /download/storage/v1/...; accept every form.
  const m = u.pathname.match(/^(\/download)?(\/storage\/v1)?\/b\/([^/]+)\/o\/(.+)$/);
  if (!m) { res.writeHead(404); return res.end("{}"); }
  const name = decodeURIComponent(m[4]);
  const media = !!m[1] || u.searchParams.get("alt") === "media";
  if (req.method === "DELETE") {
    const ifGen = u.searchParams.get("ifGenerationMatch");
    push(stats.deletes, name, { ifGenerationMatch: ifGen });
    const o = uploaded.get(name);
    if (!o) { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: 404, message: "Not Found" } })); }
    if (ifGen !== null && ifGen !== o.generation) { res.writeHead(412, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: 412, message: "Precondition Failed" } })); }
    uploaded.delete(name);
    res.writeHead(204);
    return res.end();
  }
  if (req.method === "GET" && !media) {
    bump(stats.metadata, name);
    if (name.includes("meta404")) { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: 404, message: "Not Found" } })); }
    const answerMeta = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(meta(name))); };
    if (name.includes("holdmeta")) { held.set(name, [...(held.get(name) || []), answerMeta]); return; }
    return answerMeta();
  }
  if (req.method === "GET" && media) {
    const n = attempts(name).length + 1;
    const delay = name.includes("verylate") ? 2500 : name.includes("late") ? Number(process.env.EMU_DELAY_MS || 400) : 0;
    res.on("close", () => { if (!res.writableFinished) bump(stats.aborted, name); else bump(stats.completed, name); });
    setTimeout(() => {
      const answer = (status) => attempts(name).push(status);
      if (name.includes("media404")) { answer(404); res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: 404, message: "Not Found" } })); }
      if (name.includes("err500") || (name.includes("flaky") && n === 1)) { answer(500); res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: 500, message: "Backend Error" } })); }
      // "midfail": EVERY attempt (including the SDK's ranged retries) sends headers plus 4 KiB and then drops the socket
      if (name.includes("midfail")) { answer(200); res.writeHead(200, { "content-type": "application/pdf", "content-length": String(bytes.length) }); res.write(bytes.subarray(0, 4096)); setTimeout(() => res.socket.destroy(), 50); return; }
      const object = stored(name);
      const body = name.includes("badsha") ? Buffer.concat([bytes.subarray(0, bytes.length - 1), Buffer.from([8])])
        : name.includes("sdkcorrupt") ? Buffer.concat([object.subarray(0, object.length - 1), Buffer.from([object[object.length - 1] ^ 0xff])])
        : object;
      const hashed = name.includes("hashed") || name.includes("sdkcorrupt");
      const integrity = hashed ? { "x-goog-hash": `crc32c=${crc32cOf(object)},md5=${md5Of(object)}`, "x-goog-stored-content-encoding": "identity", "x-goog-stored-content-length": String(object.length) } : {};
      answer(200);
      res.writeHead(200, { "content-type": "application/pdf", "content-length": String(body.length), ...integrity });
      if (name.includes("slowbody")) {
        let off = 0;
        const tick = () => { if (res.destroyed) return; const end = Math.min(off + 8192, body.length); res.write(body.subarray(off, end)); off = end; if (off < body.length) setTimeout(tick, 20); else res.end(); };
        return tick();
      }
      res.end(body);
    }, delay);
    return;
  }
  res.writeHead(405); res.end();
});
srv.on("connection", (s) => { stats.open += 1; s.on("close", () => { stats.open -= 1; }); });
srv.listen(PORT, "127.0.0.1", () => { log("listening", PORT, "sha", sha); process.stdout.write(`${sha}\n`); });
