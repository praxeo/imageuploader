import test, { before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open as openFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, devices } from "playwright";
import { filesUnder, startRecorder, startWorker } from "./helpers.js";

let worker, recorder, browser, jpeg, contexts, problems;

before(async () => {
  worker = await startWorker(8803);
  recorder = await startRecorder(8804, 8803);
  browser = await chromium.launch();
  const page = await browser.newPage();
  jpeg = Buffer.from(await page.evaluate(async () => {
    const c = Object.assign(document.createElement("canvas"), { width: 900, height: 600 });
    const g = c.getContext("2d");
    for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(${i * 37} 70% 50%)`; g.fillRect(i * 53 % 900, i * 31 % 600, 60, 40); }
    return c.toDataURL("image/jpeg", 0.9).split(",")[1];
  }), "base64");
  // A location tag, as a phone camera would add it.
  const tag = Buffer.from("Exif\0\0GPS 33.5021 -86.8064");
  const size = Buffer.alloc(2);
  size.writeUInt16BE(tag.length + 2);
  jpeg = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), size, tag, jpeg.subarray(2)]);
  await page.close();
});
after(async () => { await browser?.close(); recorder?.stop(); await worker?.stop(); });

beforeEach(() => { contexts = []; problems = []; });
afterEach(async () => {
  for (const c of contexts) await c.close();
  assert.deepEqual(problems, [], "nothing should be reported in the browser console");
});

async function open(url, options) {
  const context = await browser.newContext(options);
  contexts.push(context);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", e => problems.push(String(e)));
  page.on("console", m => m.type() === "error" && !/Failed to load resource/.test(m.text()) && problems.push(m.text()));
  await page.goto(url);
  return page;
}
const openComputer = () => open(recorder.url, { viewport: { width: 1280, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
const openPhone = link => open(link, devices["Pixel 7"]);

async function linkFrom(computer) {
  await computer.click("#link");
  return computer.evaluate(() => navigator.clipboard.readText());
}
async function pair() {
  const computer = await openComputer();
  const link = await linkFrom(computer);
  const phone = await openPhone(link);
  await phone.waitForSelector("body.ok");
  return { computer, phone, link };
}
const pickPhoto = (phone, name = "mrn-4471-wound.jpg") => phone.setInputFiles("#photos", { name, mimeType: "image/jpeg", buffer: jpeg });
const pickFile = (phone, name, buffer) => phone.setInputFiles("#files", { name, mimeType: "application/pdf", buffer });
const sent = phone => phone.waitForFunction(() => /^Sent /.test(document.getElementById("msg").textContent));
async function photoBytes(computer) {
  const [download] = await Promise.all([computer.waitForEvent("download"), computer.click("article a")]);
  return readFile(await download.path());
}

test("both screens say Verified and show the same code", async () => {
  const { computer, phone } = await pair();
  await computer.waitForSelector("body.phone");
  const code = await phone.textContent("#code");
  assert.match(code, /^[2-9A-Z]{3}-[2-9A-Z]{3}$/);
  assert.equal(await computer.textContent("#codes"), code);
  assert.match(await phone.textContent("#head"), /Verified/);
  assert.match(await computer.textContent("#head"), /verified/i);
});

test("the computer claims nothing is verified before a phone has answered", async () => {
  const computer = await openComputer();
  await computer.waitForFunction(() => document.getElementById("head").textContent);
  assert.doesNotMatch(await computer.textContent("#panel"), /verified/i);
  assert.equal(await computer.textContent("#codes"), "");
});

test("a photo arrives, and the server never saw it, its name or the key in the link", async () => {
  const { computer, phone, link } = await pair();
  const earlier = recorder.received().length;
  await pickPhoto(phone);
  await phone.selectOption("#size", "small");
  await phone.click("#send");
  await sent(phone);
  await computer.waitForSelector("article img");

  const photo = await photoBytes(computer);
  assert.deepEqual([...photo.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(jpeg.includes("GPS 33.5021") && !photo.includes("GPS"), "the location tag should be gone");
  assert.match(await computer.getAttribute("article a", "download"), /^mrn-4471-wound-.*\.jpg$/);

  const seen = recorder.received();
  assert.ok(seen.length - earlier > photo.length, "the recorder should have caught the photo going past");
  assert.ok(!seen.includes("mrn-4471"), "filename");
  assert.ok(!seen.includes(new URL(link).hash.slice(1)), "key from the link");
  for (let at = 0; at + 24 <= photo.length; at += Math.ceil(photo.length / 500)) {
    assert.ok(!seen.includes(photo.subarray(at, at + 24)), "photo bytes at " + at);
  }
});

test("a file of several pieces arrives byte for byte and is unreadable in storage", async () => {
  const { computer, phone } = await pair();
  const marker = "PATIENT NAME AND DIAGNOSIS ";
  const file = Buffer.concat([Buffer.from(marker.repeat(1000)), randomBytes(20 * 1024 * 1024), Buffer.from(marker)]);
  await pickFile(phone, "op-note-4471.pdf", file);
  await phone.click("#send");
  await sent(phone);
  assert.equal(await computer.textContent("article .name"), "op-note-4471.pdf");

  const [download] = await Promise.all([computer.waitForEvent("download"), computer.click("article .get")]);
  assert.equal(download.suggestedFilename(), "op-note-4471.pdf");
  const hash = b => createHash("sha256").update(b).digest("hex");
  assert.equal(hash(await readFile(await download.path())), hash(file));

  const stored = await filesUnder(worker.store);
  assert.ok(stored.some(f => f.length >= 8 * 1024 * 1024), "the stored pieces should be among the files checked");
  for (const bytes of [recorder.received(), ...stored]) {
    assert.ok(!bytes.includes("PATIENT NAME"));
    assert.ok(!bytes.includes("op-note-4471"));
  }
});

test("a message altered on the way is blocked on both screens", async () => {
  const { computer, phone } = await pair();
  await phone.route("**/send", route => {
    const body = route.request().postDataBuffer();
    body[body.length - 1] ^= 1;
    route.continue({ postData: body });
  });
  await pickPhoto(phone);
  await phone.click("#send");
  await phone.waitForSelector("body.unsafe");
  assert.ok(await phone.isDisabled("#send"));
  await computer.waitForSelector("#blocked:not([hidden])");
  assert.equal(await computer.locator("article").count(), 0);
});

test("a server that only pretends to deliver is caught", async () => {
  const { phone } = await pair();
  await phone.route("**/send", route => route.fulfill({ status: 200, body: "Relayed" }));
  await pickPhoto(phone);
  await phone.click("#send");
  await phone.waitForSelector("body.unsafe");
  assert.notEqual(await phone.textContent("#items .state"), "Sent");
  assert.ok(await phone.isDisabled("#send"));
});

test("a file damaged on the way is not called sent, and can be sent again", async () => {
  const { computer, phone } = await pair();
  let damage = true;
  await phone.route("**/files/*/2", route => {
    const body = route.request().postDataBuffer();
    if (damage) body[100] ^= 1;
    route.continue({ postData: body });
  });
  const file = randomBytes(9 * 1024 * 1024);
  await pickFile(phone, "op-note.pdf", file);
  await phone.click("#send");
  await phone.waitForFunction(() => document.getElementById("send").textContent === "Try again");
  assert.match(await phone.textContent("#msg"), /did not arrive intact/);
  assert.match(await computer.textContent("article .bad"), /did not arrive intact/);
  assert.ok(!await computer.isVisible("article .get"));

  damage = false;
  await phone.click("#send");
  await sent(phone);
  const [download] = await Promise.all([computer.waitForEvent("download"), computer.locator("article .get").first().click()]);
  assert.ok((await readFile(await download.path())).equals(file));
});

test("a file is called sent only once the computer has opened it", async () => {
  const { computer, phone } = await pair();
  let release;
  const held = new Promise(ok => release = ok);
  await computer.route("**/files/*", async route => { await held; route.continue(); });
  await pickFile(phone, "op-note.pdf", randomBytes(1000));
  await phone.click("#send");
  await computer.waitForSelector("article");
  await phone.waitForTimeout(500);
  assert.notEqual(await phone.textContent("#items .state"), "Sent");
  release();
  await sent(phone);
  assert.ok(await computer.isVisible("article .get"));
});

test("a dropped request is retried without anyone noticing", async () => {
  const { computer, phone } = await pair();
  let drop = true;
  await phone.route("**/files/*/2", route => { if (!drop) return route.continue(); drop = false; route.abort(); });
  const starts = [];
  phone.on("request", r => r.url().endsWith("/files") && starts.push(r));
  await pickFile(phone, "op-note.pdf", randomBytes(9 * 1024 * 1024));
  await phone.click("#send");
  await sent(phone);
  assert.equal(starts.length, 1, "the upload should carry on, not start over");
  assert.equal(await computer.locator("article").count(), 1);
});

test("a computer that does not answer is not left looking verified", async () => {
  const { phone } = await pair();
  await phone.route("**/send", route => route.fulfill({ status: 504, body: "The computer did not answer" }));
  await pickPhoto(phone);
  await phone.click("#send");
  await phone.waitForSelector("body.gone", { timeout: 1000 });
  assert.match(await phone.textContent("#msg"), /isn’t answering/);
});

test("the computer warns before unsaved photos are lost, and not after they are saved", async () => {
  const { computer, phone } = await pair();
  const closing = async () => {
    const asked = computer.waitForEvent("dialog", { timeout: 700 }).then(async d => { await d.dismiss(); return d.type(); }, () => null);
    await computer.evaluate(() => { setTimeout(() => location.reload()); });
    return asked;
  };
  assert.ok(!await computer.isVisible("#keep"));
  await pickPhoto(phone);
  await phone.click("#send");
  await sent(phone);
  assert.match(await computer.textContent("#keep:visible"), /close or reload/);
  assert.ok((await computer.locator("#keep").boundingBox()).y < 300, "without scrolling");
  assert.equal(await closing(), "beforeunload");
  await computer.click("article .copy");
  await computer.waitForFunction(() => document.querySelector("article .copy").textContent === "Copied");
  assert.equal(await closing(), null);
});

test("an upright iPad still shows the code to scan", async () => {
  const pad = await open(recorder.url, { viewport: { width: 768, height: 1024 }, hasTouch: true, isMobile: true });
  await pad.waitForSelector(".qr svg");
  assert.ok(await pad.isVisible(".qr"));
  assert.match(await pad.textContent("#head"), /Scan/);
});

test("a replayed message does not add a second photo", async () => {
  const { computer, phone, link } = await pair();
  let body;
  await phone.route("**/send", route => { body = route.request().postDataBuffer(); route.continue(); });
  await pickPhoto(phone);
  await phone.click("#send");
  await sent(phone);
  const room = new URL(link).pathname.split("/")[2];
  assert.equal((await fetch(`${worker.url}/api/${room}/send`, { method: "POST", body })).status, 200);
  await computer.waitForTimeout(300);
  assert.equal(await computer.locator("article").count(), 1);
});

test("trying again after a lost answer does not add a second photo", async () => {
  const { computer, phone } = await pair();
  let losses = 3; // the page tries three times by itself
  await phone.route("**/send", async route => {
    if (!losses--) { losses = 0; return route.continue(); }
    await route.fetch();
    await route.abort();
  });
  await pickPhoto(phone);
  await phone.click("#send");
  await phone.waitForFunction(() => document.getElementById("send").textContent === "Try again");
  await computer.waitForSelector("article");
  await phone.click("#send");
  await sent(phone);
  assert.equal(await computer.locator("article").count(), 1);
});

test("a photo rotated after a lost answer is sent as the new picture", async () => {
  const { computer, phone } = await pair();
  let losses = 3; // the page tries three times by itself
  await phone.route("**/send", async route => {
    if (!losses--) { losses = 0; return route.continue(); }
    await route.fetch();
    await route.abort();
  });
  await pickPhoto(phone);
  await phone.click("#send");
  await phone.waitForFunction(() => document.getElementById("send").textContent === "Try again");
  await phone.click("li .turn");
  await phone.waitForFunction(() => !document.getElementById("send").disabled);
  await phone.click("#send");
  await sent(phone);
  await computer.waitForFunction(() => document.querySelectorAll("article").length === 2);
});

test("a link without its key, or with a damaged one, asks for a new scan", async () => {
  const { link } = await pair();
  for (const bad of [link.split("#")[0], link.slice(0, -5), link + "zz"]) {
    const phone = await openPhone(bad);
    await phone.waitForSelector("body.broken");
    assert.match(await phone.textContent("header"), /scan/i);
    assert.ok(!await phone.isVisible("#photos + *, .pick"));
  }
});

test("two phones can send to one computer, each with its own code", async () => {
  const { computer, phone, link } = await pair();
  const second = await openPhone(link);
  await second.waitForSelector("body.ok");
  const codes = [await phone.textContent("#code"), await second.textContent("#code")];
  assert.notEqual(codes[0], codes[1]);
  for (const code of codes) assert.ok((await computer.textContent("#codes")).includes(code));
  await pickPhoto(phone);
  await pickPhoto(second);
  await Promise.all([phone.click("#send"), second.click("#send")]);
  await Promise.all([sent(phone), sent(second)]);
  assert.equal(await computer.locator("article").count(), 2);
  assert.deepEqual((await computer.locator("article .from:visible").allTextContents()).sort(), [...codes].sort());
});

test("after a dropped connection the same phone can send without a new scan", async () => {
  const { computer, phone } = await pair();
  const code = await phone.textContent("#code");
  recorder.dropConnections();
  await computer.waitForSelector("body.off");
  await computer.waitForSelector("body:not(.off)");
  await pickPhoto(phone);
  await phone.click("#send");
  await sent(phone);
  await computer.waitForSelector("article img");
  assert.equal(await phone.textContent("#code"), code);
});

test("closing the computer's page leaves the phone saying it is not connected", async () => {
  const { computer, phone } = await pair();
  await computer.close();
  await pickPhoto(phone);
  await phone.click("#send");
  await phone.waitForSelector("body.gone");
  assert.match(await phone.textContent("#msg"), /isn’t connected/);
});

test("size, rotate, black and white, copy and download still work", async () => {
  const { computer, phone } = await pair();
  await pickPhoto(phone);
  await phone.selectOption("#size", "nano");
  await phone.check("#gray");
  await phone.click("li .turn");
  await phone.waitForFunction(() => !document.getElementById("send").disabled);
  await phone.click("#send");
  await sent(phone);
  await computer.waitForSelector("article img");
  const look = () => computer.evaluate(async () => {
    const im = document.querySelector("article img");
    await im.decode();
    const c = Object.assign(document.createElement("canvas"), { width: im.naturalWidth, height: im.naturalHeight });
    c.getContext("2d").drawImage(im, 0, 0);
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let color = 0;
    for (let i = 0; i < d.length; i += 4) color = Math.max(color, Math.abs(d[i] - d[i + 1]), Math.abs(d[i + 1] - d[i + 2]));
    return { w: c.width, h: c.height, color };
  });
  const first = await look();
  assert.deepEqual([first.w, first.h], [240, 360]);
  assert.ok(first.color < 12, "gray, got " + first.color);
  assert.ok((await photoBytes(computer)).length <= 20 * 1024);

  await computer.click("article .turn");
  await computer.waitForFunction(() => document.querySelector("article img").naturalWidth === 360);
  await computer.click("article .copy");
  await computer.waitForFunction(() => document.querySelector("article .copy").textContent === "Copied");
  assert.deepEqual(await computer.evaluate(async () => (await navigator.clipboard.read())[0].types), ["image/png"]);
});

test("the QR code holds the link, large and small", async () => {
  const { computer, phone, link } = await pair();
  const reader = await open("about:blank");
  await reader.addScriptTag({ path: "node_modules/jsqr/dist/jsQR.js" });
  const scan = async () => {
    const png = (await computer.locator(".qr").screenshot()).toString("base64");
    return reader.evaluate(async png => {
      const im = new Image();
      im.src = "data:image/png;base64," + png;
      await im.decode();
      const c = Object.assign(document.createElement("canvas"), { width: im.width, height: im.height });
      c.getContext("2d").drawImage(im, 0, 0);
      return jsQR(c.getContext("2d").getImageData(0, 0, c.width, c.height).data, c.width, c.height)?.data;
    }, png);
  };
  assert.equal(await scan(), link);
  await pickPhoto(phone);
  await phone.click("#send");
  await sent(phone);
  await computer.waitForSelector("body.items");
  await computer.waitForTimeout(600);
  assert.equal(await scan(), link);
});

test("files that are empty or too large are explained, not sent", async () => {
  const { phone } = await pair();
  await pickFile(phone, "empty.pdf", Buffer.alloc(0));
  assert.match(await phone.textContent("li .state"), /empty/);
  assert.ok(!await phone.isVisible("#send"));

  const dir = await mkdtemp(join(tmpdir(), "relay-big-"));
  try {
    const big = await openFile(join(dir, "big.mov"), "w");
    await big.truncate(1024 ** 3 + 1); // takes up no space
    await big.close();
    await phone.setInputFiles("#files", join(dir, "big.mov"));
    assert.match(await phone.textContent("li:last-child .state"), /up to 1\.00 GB/);
    assert.ok(!await phone.isVisible("#send"));
  } finally { await rm(dir, { recursive: true }); }
});
