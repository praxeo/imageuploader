import test from "node:test";
import assert from "node:assert/strict";
import { createComputer, createPhone, roomFor, newFileKey, fileCipher, FILE_CHUNK, TAG } from "../public/crypto.js";

const photo = crypto.getRandomValues(new Uint8Array(50_000));
const contains = (haystack, needle) => Buffer.from(haystack).includes(Buffer.from(needle));

async function pair() {
  const computer = await createComputer();
  return { computer, phone: await createPhone(computer.key) };
}

test("the computer opens what the phone sealed, and both show the same code", async () => {
  const { computer, phone } = await pair();
  const got = await computer.accept(await phone.seal({ type: "photo", name: "wound.jpg" }, photo));
  assert.deepEqual(got.meta, { type: "photo", name: "wound.jpg" });
  assert.deepEqual(got.body, photo);
  assert.equal(got.code, phone.code);
  assert.match(phone.code, /^[2-9A-HJ-NP-Z]{3}-[2-9A-HJ-NP-Z]{3}$/);
});

test("the phone opens the computer's reply", async () => {
  const { computer, phone } = await pair();
  const got = await computer.accept(await phone.seal({ type: "hello" }));
  assert.deepEqual(await phone.open(await got.reply({ ok: 1 })), { ok: 1 });
});

test("a sealed message holds neither the filename nor any run of the photo", async () => {
  const { phone } = await pair();
  const sealed = await phone.seal({ type: "photo", name: "wound.jpg" }, photo);
  assert.ok(!contains(sealed, "wound"));
  for (let at = 0; at + 16 <= photo.length; at += 16) assert.ok(!contains(sealed, photo.subarray(at, at + 16)));
});

test("the same message sealed twice looks different", async () => {
  const { phone } = await pair();
  assert.notDeepEqual(await phone.seal({ a: 1 }), await phone.seal({ a: 1 }));
});

test("one changed bit anywhere is refused", async () => {
  const { computer, phone } = await pair();
  const sealed = await phone.seal({ type: "photo" }, photo.subarray(0, 40));
  for (let at = 0; at < sealed.length; at++) {
    const bad = sealed.slice();
    bad[at] ^= 1;
    await assert.rejects(computer.accept(bad), `byte ${at}`);
  }
});

test("empty and truncated messages are refused", async () => {
  const { computer, phone } = await pair();
  const sealed = await phone.seal({ type: "hello" });
  for (const length of [0, 1, 64, 65, 76, 77, sealed.length - 1]) {
    await assert.rejects(computer.accept(sealed.subarray(0, length)), `length ${length}`);
  }
});

test("another computer cannot open it, even knowing the link", async () => {
  const { phone } = await pair();
  const other = await createComputer();
  await assert.rejects(other.accept(await phone.seal({ type: "photo" }, photo)));
});

test("a reply that did not come from the scanned computer is refused", async () => {
  const { computer, phone } = await pair();
  const impostor = await createComputer();
  const toImpostor = await createPhone(impostor.key);
  const forged = await (await impostor.accept(await toImpostor.seal({ type: "hello" }))).reply({ ok: 1 });
  await assert.rejects(phone.open(forged));
  await assert.rejects(phone.open(new TextEncoder().encode("Relayed")));
  await assert.rejects(phone.open(new Uint8Array()));
  // The phone's own message bounced back must not pass as an answer either.
  await assert.rejects(phone.open((await phone.seal({ ok: 1 })).subarray(65)));
  assert.ok(computer);
});

test("two phones get different codes and can both send", async () => {
  const { computer, phone } = await pair();
  const second = await createPhone(computer.key);
  const a = await computer.accept(await phone.seal({ n: 1 }));
  const b = await computer.accept(await second.seal({ n: 2 }));
  assert.equal(a.code, phone.code);
  assert.equal(b.code, second.code);
  assert.notEqual(a.code, b.code);
});

test("the room comes from the secret, and the link does not hold the secret", async () => {
  const { computer } = await pair();
  assert.equal(await roomFor(computer.secret), computer.room);
  assert.match(computer.room, /^[\w-]{16}$/);
  assert.notEqual(await roomFor(computer.secret + "x"), computer.room);
  assert.ok(!computer.key.includes(computer.secret));
});

test("a missing, cut or altered key in the link throws", async () => {
  const { computer } = await pair();
  for (const key of ["", "abc", "!!!", computer.key.slice(0, -4), computer.key.slice(0, -4) + "AAAA"]) {
    await assert.rejects(createPhone(key), key);
  }
});

test("file pieces round-trip and grow by exactly TAG bytes", async () => {
  const cipher = await fileCipher(newFileKey());
  const sealed = await cipher.seal(photo, 0, true);
  assert.equal(sealed.byteLength, photo.length + TAG);
  assert.deepEqual(new Uint8Array(await cipher.open(sealed, 0, true)), photo);
  assert.equal(FILE_CHUNK, 8 * 1024 * 1024);
});

test("file pieces that were swapped, cut short or sealed with another key are refused", async () => {
  const cipher = await fileCipher(newFileKey());
  const first = await cipher.seal(photo, 0, false);
  await assert.rejects(cipher.open(first, 1, false), "moved");
  await assert.rejects(cipher.open(first, 0, true), "file ends early");
  await assert.rejects((await fileCipher(newFileKey())).open(first, 0, false), "other key");
});
