import { DurableObject } from "cloudflare:workers";
import { roomFor, sealedSize, FILE_CHUNK, FILE_MAX, TAG } from "../public/crypto.js";

// Everything that passes through here was sealed by the sender's browser. The
// server holds no keys: it moves and stores bytes it cannot read.

const MAX_MESSAGE = 3 * 1024 * 1024;
const PIECE = FILE_CHUNK + TAG;
const ANSWER_MS = 30 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const LOCAL = ["localhost", "127.0.0.1"];

const text = (body, status) => new Response(body, { status });

function secured(response, url) {
  if (response.status === 101) return response;
  const out = new Response(response.body, response);
  const socket = (url.protocol === "https:" ? "wss://" : "ws://") + url.host; // older Safari needs it spelled out
  for (const [name, value] of Object.entries({
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; "
      + `connect-src 'self' ${socket}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "geolocation=(), microphone=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store"
  })) out.headers.set(name, value);
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === "http:" && !LOCAL.includes(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.href, 301);
    }
    return secured(await route(request, env, url), url);
  }
};

async function route(request, env, url) {
  const page = name => env.ASSETS.fetch(new URL(name, url));

  // Only these exact addresses reach a room, so nothing can slip past the checks below.
  const api = url.pathname.match(/^\/api\/([\w-]{16})\/(ws|send|files(?:\/[0-9a-f-]{36}(?:\/\d{1,4})?)?)$/);
  if (!api) {
    if (request.method !== "GET") return text("Not found", 404);
    if (url.pathname === "/") return page("/desktop.html");
    if (/^\/u\/[\w-]{16}$/.test(url.pathname)) return page("/phone.html");
    if (url.pathname.startsWith("/d/")) return Response.redirect(url.origin + "/", 302); // bookmarks from before
    return env.ASSETS.fetch(request);
  }

  const [, room, rest] = api;
  const owns = async secret => await roomFor(secret || "") === room;
  const relay = () => env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);

  // Only the computer that made the room knows the secret behind its name.
  if (rest === "ws") {
    if (request.headers.get("Upgrade") !== "websocket") return text("Expected WebSocket", 426);
    const [, secret] = (request.headers.get("Sec-WebSocket-Protocol") || "").split(/\s*,\s*/);
    return await owns(secret) ? relay() : text("Not your room", 403);
  }

  const file = rest.match(/^files\/([0-9a-f-]{36})$/);
  if (file && request.method === "GET") {
    if (!await owns((request.headers.get("Authorization") || "").replace(/^Bearer /, ""))) return text("Not your room", 403);
    const object = await env.FILES.get(`${room}/${file[1]}`);
    if (!object) return text("File expired or not found", 404);
    return new Response(object.body, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(object.size) } });
  }

  return relay();
}

export class RelayRoom extends DurableObject {
  computer = null;
  waiting = new Map();
  count = 0;

  async fetch(request) {
    const [, , room, action, id, part] = new URL(request.url).pathname.split("/");
    if (action === "ws") return this.connect();
    if (action === "send" && request.method === "POST") return this.send(request);
    if (action === "files") {
      if (!this.computer) return text("No computer connected", 409);
      if (!id && request.method === "POST") return this.startFile(request, room);
      const upload = await this.ctx.storage.get(`upload:${id}`);
      if (!upload) {
        const finished = !part && await this.ctx.storage.get(`file:${id}`); // a repeat after a lost answer
        return finished ? text("Stored") : text("Upload not found", 404);
      }
      if (part && request.method === "PUT") return this.storePiece(request, upload, Number(part));
      if (!part && request.method === "POST") return this.finishFile(request, upload, id);
    }
    return text("Not found", 404);
  }

  /* ---- messages: each goes to the computer, and its answer goes back ---- */

  connect() {
    const [client, server] = Object.values(new WebSocketPair());
    server.binaryType = "arraybuffer";
    server.accept();
    try { this.computer?.close(4001, "Replaced by a newer connection"); } catch {}
    this.computer = server;

    const left = () => {
      if (this.computer === server) this.computer = null;
      for (const wait of this.waiting.values()) if (wait.computer === server) wait.done(text("The computer disconnected", 409));
    };
    server.addEventListener("close", left);
    server.addEventListener("error", left);
    server.addEventListener("message", ({ data }) => {
      if (typeof data === "string" || data.byteLength < 4) return; // keep-alive
      this.waiting.get(new DataView(data).getUint32(0))?.done(new Response(data.slice(4)));
    });
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "relay" } });
  }

  async send(request) {
    if (!this.computer) return text("No computer connected", 409);
    if (Number(request.headers.get("Content-Length")) > MAX_MESSAGE) return text("Message too large", 413);
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.length > MAX_MESSAGE) return text("Message too large", 413);

    const { computer } = this;
    if (!computer) return text("The computer disconnected", 409);
    const number = this.count = (this.count + 1) >>> 0;
    const frame = new Uint8Array(4 + body.length);
    new DataView(frame.buffer).setUint32(0, number);
    frame.set(body, 4);

    return new Promise(resolve => {
      const done = response => { clearTimeout(timer); this.waiting.delete(number); resolve(response); };
      const timer = setTimeout(() => done(text("The computer did not answer", 504)), ANSWER_MS);
      this.waiting.set(number, { computer, done });
      try { computer.send(frame); } catch { done(text("The computer disconnected", 409)); }
    });
  }

  /* ---- files: sealed pieces in R2, for a day at most ---- */

  async startFile(request, room) {
    const { size } = await request.json().catch(() => null) || {};
    if (size === undefined) return text("Missing size", 400);
    if (!Number.isSafeInteger(size) || size < 1 || size > sealedSize(FILE_MAX)) return text("Unsupported file size", 413);
    const id = crypto.randomUUID();
    const key = `${room}/${id}`;
    const { uploadId } = await this.env.FILES.createMultipartUpload(key);
    const expiresAt = Date.now() + Number(this.env.FILE_HOURS || 24) * 60 * 60 * 1000;
    await this.ctx.storage.put(`upload:${id}`, { key, uploadId, pieces: Math.ceil(size / PIECE), expiresAt });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(expiresAt);
    return Response.json({ id });
  }

  async storePiece(request, { key, uploadId, pieces }, number) {
    if (!(Number.isInteger(number) && number >= 1 && number <= pieces)) return text("Bad piece number", 400);
    if (Number(request.headers.get("Content-Length")) > PIECE) return text("Piece too large", 413);
    const { partNumber, etag } = await this.env.FILES.resumeMultipartUpload(key, uploadId).uploadPart(number, request.body);
    return Response.json({ partNumber, etag });
  }

  async finishFile(request, { key, uploadId, expiresAt }, id) {
    const { parts } = await request.json().catch(() => null) || {};
    if (!Array.isArray(parts) || !parts.length) return text("No pieces", 400);
    try { await this.env.FILES.resumeMultipartUpload(key, uploadId).complete(parts); }
    catch { return text("The file did not arrive whole", 400); }
    await this.ctx.storage.put(`file:${id}`, { key, expiresAt });
    await this.ctx.storage.delete(`upload:${id}`);
    return text("Stored");
  }

  async alarm() {
    const now = Date.now();
    let next = Infinity;
    for (const [name, { key, uploadId, expiresAt }] of await this.ctx.storage.list()) {
      if (expiresAt > now) { next = Math.min(next, expiresAt); continue; }
      try {
        if (name.startsWith("file:")) await this.env.FILES.delete(key);
        else await this.env.FILES.resumeMultipartUpload(key, uploadId).abort();
        await this.ctx.storage.delete(name);
      } catch { next = Math.min(next, now + RETRY_MS); }
    }
    if (next < Infinity) await this.ctx.storage.setAlarm(next);
  }
}
