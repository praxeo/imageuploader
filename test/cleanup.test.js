import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// The Worker runs here with stand-ins for storage, so that failures can be caused on purpose.
registerHooks({
  resolve: (name, context, next) => name === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { Object.assign(this, { ctx, env }) } }", shortCircuit: true }
    : next(name, context)
});
const { RelayRoom } = await import("../src/worker.js");

function roomWith(records, failing = []) {
  const kept = new Map(Object.entries(records)), gone = [];
  let alarm = null;
  const remove = key => { if (failing.includes(key)) throw Error("storage is down"); gone.push(key); };
  const room = new RelayRoom({ storage: {
    list: async () => new Map(kept),
    delete: async name => kept.delete(name),
    setAlarm: async at => { alarm = at; }
  } }, { FILES: {
    delete: async key => remove(key),
    resumeMultipartUpload: key => ({ abort: async () => remove(key) })
  } });
  return { room, kept, gone, alarm: () => alarm };
}
const past = Date.now() - 1000, future = Date.now() + 3_600_000;

test("expired files and unfinished uploads are deleted, current ones are kept", async () => {
  const r = roomWith({
    "file:a": { key: "a", expiresAt: past },
    "upload:b": { key: "b", uploadId: "1", expiresAt: past },
    "file:c": { key: "c", expiresAt: future }
  });
  await r.room.alarm();
  assert.deepEqual(r.gone.sort(), ["a", "b"]);
  assert.deepEqual([...r.kept.keys()], ["file:c"]);
  assert.equal(r.alarm(), future);
});

test("unencrypted leftovers from the version before this one are deleted too", async () => {
  const r = roomWith({
    "file:a": { key: "room/a/photo.pdf", uploadId: "1", filename: "photo.pdf", mime: "application/pdf", size: 9, expiresAt: past },
    "upload:b": { key: "room/b/photo.pdf", uploadId: "2", filename: "photo.pdf", mime: "application/pdf", size: 9 }
  });
  await r.room.alarm();
  assert.deepEqual(r.gone.sort(), ["room/a/photo.pdf", "room/b/photo.pdf"]);
  assert.equal(r.kept.size, 0);
});

test("one failed deletion does not stop the others, and is tried again", async () => {
  const r = roomWith({
    "file:a": { key: "a", expiresAt: past },
    "upload:b": { key: "b", uploadId: "1", expiresAt: past },
    "file:c": { key: "c", expiresAt: past }
  }, ["a", "b"]);
  await r.room.alarm();
  assert.deepEqual(r.gone, ["c"]);
  assert.deepEqual([...r.kept.keys()], ["file:a", "upload:b"]);
  assert.ok(r.alarm() > Date.now() && r.alarm() < future);
});
