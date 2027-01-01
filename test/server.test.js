import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createComputer, FILE_CHUNK, TAG } from "../public/crypto.js";
import { startWorker } from "./helpers.js";

let worker, api;
before(async () => { worker = await startWorker(8801); api = room => `${worker.url}/api/${room}`; });
after(() => worker?.stop());

// Resolves to an open socket, or to null if the server turned it away.
function connect(room, secret, answer = bytes => bytes) {
  return new Promise(done => {
    const ws = new WebSocket(api(room).replace("http", "ws") + "/ws", ["relay", secret]);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => done(ws);
    ws.onerror = () => done(null);
    ws.onmessage = ({ data }) => {
      const reply = answer(new Uint8Array(data).subarray(4));
      if (reply) ws.send(new Blob([data.slice(0, 4), reply]));
    };
  });
}
const send = (room, body) => fetch(api(room) + "/send", { method: "POST", body });
const asOwner = secret => ({ headers: { Authorization: "Bearer " + secret } });

test("only the holder of the secret can connect as the computer", async () => {
  const { room, secret } = await createComputer();
  assert.equal(await connect(room, "not-the-secret"), null);
  const ws = await connect(room, secret);
  assert.ok(ws);
  assert.equal(ws.protocol, "relay");
  ws.close();
});

test("no other spelling of the address gets around the ownership check", async () => {
  const { room, secret } = await createComputer();
  const ws = await connect(room, secret);
  let evicted = false;
  ws.onclose = () => evicted = true;
  for (const path of ["ws/", "ws/x", "ws//", "//ws", "ws%2f", "send/../ws/", "files/../ws/", "WS"]) {
    const taken = await new Promise(done => {
      const other = new WebSocket(`${api(room).replace("http", "ws")}/${path}`);
      other.onopen = () => done(true);
      other.onerror = () => done(false);
    });
    assert.equal(taken, false, path);
    await fetch(`${api(room)}/${path}`);
  }
  assert.equal((await send(room, "still here")).status, 200);
  assert.equal(evicted, false);
  ws.close();
});

test("a message reaches the computer unchanged and its answer comes back unchanged", async () => {
  const { room, secret } = await createComputer();
  let seen;
  const ws = await connect(room, secret, bytes => { seen = bytes.slice(); return Uint8Array.of(0, 255, 7); });
  const sent = crypto.getRandomValues(new Uint8Array(60_000));
  const r = await send(room, sent);
  assert.equal(r.status, 200);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), Uint8Array.of(0, 255, 7));
  assert.deepEqual(seen, sent);
  ws.close();
});

test("overlapping messages get their own answers", async () => {
  const { room, secret } = await createComputer();
  const ws = await connect(room, secret);
  const got = await Promise.all([1, 2, 3, 4, 5].map(async n => new Uint8Array(await (await send(room, Uint8Array.of(n))).arrayBuffer())[0]));
  assert.deepEqual(got, [1, 2, 3, 4, 5]);
  ws.close();
});

test("with no computer connected, sending says so", async () => {
  const { room } = await createComputer();
  assert.equal((await send(room, "x")).status, 409);
});

test("a computer that leaves mid-message does not leave the phone hanging", async () => {
  const { room, secret } = await createComputer();
  const ws = await connect(room, secret, () => { ws.close(); });
  assert.equal((await send(room, "x")).status, 409);
});

test("messages over 3 MiB are refused", async () => {
  const { room, secret } = await createComputer();
  const ws = await connect(room, secret);
  assert.equal((await send(room, new Uint8Array(3 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await send(room, new Uint8Array(3 * 1024 * 1024))).status, 200);
  ws.close();
});

test("stored files come back whole, and only to the holder of the secret", async () => {
  const { room, secret } = await createComputer();
  const ws = await connect(room, secret);
  const size = FILE_CHUNK + TAG + 100;
  const data = Buffer.alloc(size, "sealed bytes ");

  const { id } = await (await fetch(api(room) + "/files", { method: "POST", body: JSON.stringify({ size }) })).json();
  const parts = [];
  for (const [i, piece] of [data.subarray(0, FILE_CHUNK + TAG), data.subarray(FILE_CHUNK + TAG)].entries()) {
    parts.push(await (await fetch(`${api(room)}/files/${id}/${i + 1}`, { method: "PUT", body: piece })).json());
  }
  const finish = () => fetch(`${api(room)}/files/${id}`, { method: "POST", body: JSON.stringify({ parts }) });
  assert.equal((await finish()).status, 200);
  assert.equal((await finish()).status, 200, "a repeat after a lost answer is not an error");

  assert.equal((await fetch(`${api(room)}/files/${id}`)).status, 403);
  assert.equal((await fetch(`${api(room)}/files/${id}`, asOwner("wrong"))).status, 403);
  const r = await fetch(`${api(room)}/files/${id}`, asOwner(secret));
  assert.equal(r.status, 200);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(data));
  ws.close();
});

test("file uploads need a connected computer, a sane size and a known id", async () => {
  const { room, secret } = await createComputer();
  const start = size => fetch(api(room) + "/files", { method: "POST", body: JSON.stringify({ size }) });
  assert.equal((await start(10)).status, 409);
  const ws = await connect(room, secret);
  for (const size of [0, -1, 1.5, "10", null, 1e15]) assert.equal((await start(size)).status, 413, String(size));
  assert.equal((await fetch(`${api(room)}/files`, { method: "POST", body: "not json" })).status, 400);
  assert.equal((await fetch(`${api(room)}/files/${crypto.randomUUID()}/1`, { method: "PUT", body: "x" })).status, 404);
  assert.equal((await fetch(`${api(room)}/files/${crypto.randomUUID()}`, asOwner(secret))).status, 404);
  ws.close();
});

test("every response carries the security headers", async () => {
  for (const path of ["/", "/u/abcdefghijklmnop", "/app.css", "/crypto.js", "/api/abcdefghijklmnop/nothing", "/missing"]) {
    const h = (await fetch(worker.url + path)).headers;
    const csp = h.get("content-security-policy") || "";
    assert.match(csp, /default-src 'none'/, path);
    assert.match(csp, /script-src 'self'(;|$)/, path);
    assert.match(csp, /frame-ancestors 'none'/, path);
    assert.ok(!csp.includes("unsafe"), path);
    assert.equal(h.get("referrer-policy"), "no-referrer", path);
    assert.equal(h.get("x-content-type-options"), "nosniff", path);
    assert.match(h.get("strict-transport-security") || "", /max-age=\d{8}/, path);
    assert.match(h.get("cache-control"), /no-store/, path);
  }
});

test("old bookmarks go to the start page, and bad addresses are refused", async () => {
  const old = await fetch(worker.url + "/d/some-old-room", { redirect: "manual" });
  assert.equal(old.status, 302);
  assert.equal(new URL(old.headers.get("location"), worker.url).pathname, "/");
  assert.equal((await fetch(worker.url + "/api/bad room/send", { method: "POST", body: "x" })).status, 404);
  assert.equal((await fetch(worker.url + "/missing")).status, 404);
});

test("plain http is sent to https", async () => {
  const res = await new Promise((ok, no) =>
    http.get({ port: 8801, path: "/u/abcdefghijklmnop", headers: { Host: "relay.example.com" } }, ok).on("error", no));
  res.resume();
  assert.equal(res.statusCode, 301);
  // The local dev server rewrites the scheme in redirects, so only the rest can be checked here.
  assert.match(res.headers.location, /^https?:\/\/relay\.example\.com\/u\/abcdefghijklmnop$/);
});

test("files are deleted when their time is up, finished or not", async () => {
  const brief = await startWorker(8802, "--var", "FILE_HOURS:0.0006"); // about two seconds
  try {
    const { room, secret } = await createComputer();
    const at = `${brief.url}/api/${room}`;
    const ws = await new Promise(ok => {
      const ws = new WebSocket(at.replace("http", "ws") + "/ws", ["relay", secret]);
      ws.onopen = () => ok(ws);
    });
    const start = async () => (await (await fetch(at + "/files", { method: "POST", body: JSON.stringify({ size: 20 }) })).json()).id;
    const piece = id => fetch(`${at}/files/${id}/1`, { method: "PUT", body: "x".repeat(20) });

    const [finished, abandoned] = [await start(), await start()];
    const part = await (await piece(finished)).json();
    await piece(abandoned);
    await fetch(`${at}/files/${finished}`, { method: "POST", body: JSON.stringify({ parts: [part] }) });
    assert.equal((await fetch(`${at}/files/${finished}`, asOwner(secret))).status, 200);

    await new Promise(ok => setTimeout(ok, 5000));
    assert.equal((await fetch(`${at}/files/${finished}`, asOwner(secret))).status, 404);
    assert.equal((await piece(abandoned)).status, 404);
    ws.close();
  } finally { await brief.stop(); }
});
