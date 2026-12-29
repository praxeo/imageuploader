import { DurableObject } from "cloudflare:workers";
import QRCode from "qrcode";
import desktopPage from "./desktop.html";
import phonePage from "./phone.html";

const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const FILE_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024 * 1024;
const FILE_TTL_MS = 24 * 60 * 60 * 1000;

// The computer and phone show the same color, so a phone tab left over from an
// earlier session is easy to spot. All of these carry white text at 4.5:1 or better.
const PAIR_COLORS = ["0b57c2", "00706a", "8a2c82", "9c4a00", "3b6e12"];

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  "Pragma": "no-cache",
  "Expires": "0",
  "X-Content-Type-Options": "nosniff"
};

function html(body) {
  return new Response(body, {
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": "text/html; charset=utf-8"
    }
  });
}

function fill(page, values) {
  return page.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
}

function pairColor(room) {
  let sum = 0;
  for (const c of room) sum += c.charCodeAt(0);
  return PAIR_COLORS[sum % PAIR_COLORS.length];
}

function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": "text/plain; charset=utf-8"
    }
  });
}

function roomStub(env, roomId) {
  const id = env.ROOMS.idFromName(roomId);
  return env.ROOMS.get(id);
}

function safeRoomId(value) {
  return /^[a-zA-Z0-9_-]{8,80}$/.test(value);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/") {
      const room = crypto.randomUUID();
      return Response.redirect(`${url.origin}/d/${room}`, 302);
    }

    const desktopMatch = path.match(/^\/d\/([^/]+)$/);
    if (desktopMatch && request.method === "GET") {
      const room = desktopMatch[1];
      if (!safeRoomId(room)) return text("Bad room id", 400);

      // Shorter link and lighter error correction make a coarser QR code, which scans faster.
      const token = crypto.randomUUID().replaceAll("-", "");
      const phoneUrl = `${url.origin}/u/${room}?token=${encodeURIComponent(token)}`;
      const qrSvg = await QRCode.toString(phoneUrl, {
        type: "svg",
        margin: 1,
        errorCorrectionLevel: "L"
      });

      return html(fill(desktopPage, { COLOR: pairColor(room), QR: qrSvg, TOKEN: token }));
    }

    const phoneMatch = path.match(/^\/u\/([^/]+)$/);
    if (phoneMatch && request.method === "GET") {
      const room = phoneMatch[1];
      if (!safeRoomId(room)) return text("Bad room id", 400);
      return html(fill(phonePage, { COLOR: pairColor(room) }));
    }

    const helloMatch = path.match(/^\/u\/([^/]+)\/hello$/);
    if (helloMatch && request.method === "POST") {
      const room = helloMatch[1];
      if (!safeRoomId(room)) return text("Bad room id", 400);
      return roomStub(env, room).fetch("https://relay.local/hello" + url.search);
    }

    const fileApiMatch = path.match(/^\/api\/files\/([^/]+)\/(start|part|complete)$/);
    if (fileApiMatch) {
      const [, room, action] = fileApiMatch;
      if (!safeRoomId(room)) return text("Bad room id", 400);
      const stub = roomStub(env, room);
      const relayUrl = new URL(`https://relay.local/files/${action}${url.search}`);
      relayUrl.searchParams.set("room", room);
      return stub.fetch(new Request(relayUrl, request));
    }

    const downloadMatch = path.match(/^\/files\/([^/]+)\/([^/]+)$/);
    if (downloadMatch && request.method === "GET") {
      const [, room, transferId] = downloadMatch;
      if (!safeRoomId(room) || !safeRoomId(transferId)) return text("Bad file id", 400);
      const auth = await roomStub(env, room).fetch(
        `https://relay.local/files/authorize?token=${encodeURIComponent(url.searchParams.get("token") || "")}&id=${encodeURIComponent(transferId)}`
      );
      if (!auth.ok) return auth;
      const { key, filename, mime } = await auth.json();
      const object = await env.FILES.get(key);
      if (!object) return text("File expired or not found", 404);
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("Content-Type", mime || "application/octet-stream");
      headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      headers.set("Content-Length", String(object.size));
      headers.set("Cache-Control", "private, no-store");
      return new Response(object.body, { headers });
    }

    if (phoneMatch && request.method === "POST") {
      const room = phoneMatch[1];
      if (!safeRoomId(room)) return text("Bad room id", 400);

      const len = Number(request.headers.get("content-length") || "0");
      if (len && len > MAX_UPLOAD_BYTES) return text("Image too large", 413);

      const stub = roomStub(env, room);
      return stub.fetch(new Request("https://relay.local/upload" + url.search, request));
    }

    const wsMatch = path.match(/^\/r\/([^/]+)\/ws$/);
    if (wsMatch) {
      const room = wsMatch[1];
      if (!safeRoomId(room)) return text("Bad room id", 400);

      const upgrade = request.headers.get("Upgrade");
      if (upgrade !== "websocket") return text("Expected WebSocket", 426);

      const stub = roomStub(env, room);
      return stub.fetch(new Request("https://relay.local/ws" + url.search, request));
    }

    return text("Not found", 404);
  }
};

export class RelayRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.desktop = null;
    this.token = null;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      return this.handleDesktopSocket(request, url);
    }

    if (url.pathname === "/hello") {
      if (!this.authorized(url)) return text("Desktop session not connected or token invalid", 403);
      this.desktop.send(JSON.stringify({ type: "phone" }));
      return text("Connected");
    }

    if (url.pathname === "/upload") {
      return this.handleUpload(request, url);
    }

    if (url.pathname.startsWith("/files/")) {
      return this.handleFileRequest(request, url);
    }

    return text("Not found", 404);
  }

  handleDesktopSocket(request, url) {
    const token = url.searchParams.get("token") || "";
    if (request.headers.get("Upgrade") !== "websocket") {
      return text("Expected WebSocket", 426);
    }
    if (!token) return text("Missing token", 403);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    server.accept();

    if (this.desktop) {
      try {
        this.desktop.close(4001, "Replaced by new desktop session");
      } catch {}
    }

    this.desktop = server;
    this.token = token;

    server.addEventListener("close", () => {
      if (this.desktop === server) {
        this.desktop = null;
        this.token = null;
      }
    });

    server.addEventListener("error", () => {
      if (this.desktop === server) {
        this.desktop = null;
        this.token = null;
      }
    });

    server.send(JSON.stringify({ type: "ready" }));

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async handleUpload(request, url) {
    const token = url.searchParams.get("token") || "";
    if (!this.desktop || !this.token || token !== this.token) {
      return text("Desktop session not connected or token invalid", 403);
    }

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("image/jpeg")) {
      return text("Only image/jpeg accepted", 415);
    }

    const len = Number(request.headers.get("content-length") || "0");
    if (len && len > MAX_UPLOAD_BYTES) return text("Image too large", 413);

    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > MAX_UPLOAD_BYTES) return text("Image too large", 413);
    if (buffer.byteLength < 500) return text("Image too small", 400);

    const filename =
      request.headers.get("x-filename") ||
      `photo-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`;

    try {
      this.desktop.send(JSON.stringify({
        type: "image-meta",
        filename,
        mime: "image/jpeg",
        size: buffer.byteLength,
        ts: Date.now()
      }));

      this.desktop.send(buffer);
    } catch {
      this.desktop = null;
      this.token = null;
      return text("Desktop session disconnected", 409);
    }

    return text("Relayed");
  }

  authorized(url) {
    const token = url.searchParams.get("token") || "";
    return Boolean(this.desktop && this.token && token === this.token);
  }

  async handleFileRequest(request, url) {
    if (!this.authorized(url)) return text("Desktop session not connected or token invalid", 403);

    const transferId = url.searchParams.get("id") || "";
    if (url.pathname === "/files/authorize" && request.method === "GET") {
      if (!safeRoomId(transferId)) return text("Bad file id", 400);
      const file = await this.ctx.storage.get(`file:${transferId}`);
      if (!file || file.expiresAt <= Date.now()) return text("File expired or not found", 404);
      return Response.json(file);
    }

    if (url.pathname === "/files/start" && request.method === "POST") {
      const { filename, mime, size } = await request.json();
      if (!Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES) {
        return text("Invalid or unsupported file size", 413);
      }
      const safeName = sanitizeFilename(filename);
      const transferId = crypto.randomUUID();
      const key = `${url.searchParams.get("room") || "room"}/${transferId}/${safeName}`;
      const upload = await this.env.FILES.createMultipartUpload(key, {
        httpMetadata: { contentType: mime || "application/octet-stream" },
        customMetadata: { filename: safeName, transferId }
      });
      await this.ctx.storage.put(`upload:${transferId}`, {
        key, uploadId: upload.uploadId, filename: safeName,
        mime: mime || "application/octet-stream", size
      });
      return Response.json({ transferId, chunkSize: FILE_CHUNK_BYTES });
    }

    if (!safeRoomId(transferId)) return text("Bad file id", 400);
    const info = await this.ctx.storage.get(`upload:${transferId}`);
    if (!info) return text("Upload not found", 404);

    if (url.pathname === "/files/part" && request.method === "PUT") {
      const partNumber = Number(url.searchParams.get("part"));
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
        return text("Bad part number", 400);
      }
      const length = Number(request.headers.get("content-length") || "0");
      if (length > FILE_CHUNK_BYTES) return text("Chunk too large", 413);
      const upload = this.env.FILES.resumeMultipartUpload(info.key, info.uploadId);
      const part = await upload.uploadPart(partNumber, request.body);
      return Response.json({ partNumber: part.partNumber, etag: part.etag });
    }

    if (url.pathname === "/files/complete" && request.method === "POST") {
      const { parts } = await request.json();
      if (!Array.isArray(parts) || !parts.length) return text("No upload parts", 400);
      const upload = this.env.FILES.resumeMultipartUpload(info.key, info.uploadId);
      await upload.complete(parts);
      const expiresAt = Date.now() + FILE_TTL_MS;
      await this.ctx.storage.put(`file:${transferId}`, { ...info, expiresAt });
      await this.ctx.storage.delete(`upload:${transferId}`);
      const currentAlarm = await this.ctx.storage.getAlarm();
      if (currentAlarm === null || currentAlarm > expiresAt) await this.ctx.storage.setAlarm(expiresAt);
      this.desktop.send(JSON.stringify({
        type: "file-ready", id: transferId, filename: info.filename,
        mime: info.mime, size: info.size
      }));
      return text("Stored");
    }

    return text("Not found", 404);
  }

  async alarm() {
    const now = Date.now();
    const files = await this.ctx.storage.list({ prefix: "file:" });
    let nextAlarm = null;
    for (const [storageKey, file] of files) {
      if (file.expiresAt <= now) {
        await this.env.FILES.delete(file.key);
        await this.ctx.storage.delete(storageKey);
      } else if (nextAlarm === null || file.expiresAt < nextAlarm) {
        nextAlarm = file.expiresAt;
      }
    }
    if (nextAlarm !== null) await this.ctx.storage.setAlarm(nextAlarm);
  }
}

function sanitizeFilename(value) {
  const filename = String(value || "file")
    .replace(/[\\/\u0000-\u001f\u007f]+/g, "-")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 180);
  return filename || "file";
}
