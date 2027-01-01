import { createComputer, fileCipher, sealedSize, FILE_CHUNK, TAG } from "./crypto.js";
import { encode as qrCode } from "./qr.js";

const $ = id => document.getElementById(id);
const narrowTouch = matchMedia("(max-width: 760px) and (pointer: coarse)").matches;

const SAY = {
  scan: narrowTouch
    ? ["Open this page on your computer", "Then scan the code there with this phone."]
    : ["Scan with your phone’s camera", "Your phone encrypts each photo before sending it. Only this computer can open it."],
  phone: ["Phone verified", "Your phone should show this code. Choose photos or files there."],
  items: ["Phone verified", "Your phone should show this code."],
  lost: ["Reconnecting…", "Keep this page open. You can send again once it’s back."],
  insecure: ["This browser can’t encrypt", "Open this page over https in a current browser."]
};

let computer, count = 0, retry = 1000;
const codes = [], seen = new Map(), unsaved = new Set();
const pause = ms => new Promise(ok => setTimeout(ok, ms));

function show(problem) {
  const verified = codes.length > 0;
  [$("head").textContent, $("sub").textContent] = SAY[problem || (count ? "items" : verified ? "phone" : "scan")];
  $("codes").replaceChildren(...codes.map(code => Object.assign(document.createElement("span"), { textContent: code })));
  document.body.classList.toggle("off", Boolean(problem));
  document.body.classList.toggle("insecure", problem === "insecure");
  document.body.classList.toggle("phone", verified);
  document.body.classList.toggle("verified", verified);
  document.body.classList.toggle("many", codes.length > 1);
}

/* ---- the link to phones ---- */

const phoneLink = () => `${location.origin}/u/${computer.room}#${computer.key}`;

function drawCode() {
  const { data, size } = qrCode(phoneLink(), { ecc: "L", border: 0 });
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", data.flatMap((row, y) => row.map((on, x) => on ? `M${x} ${y}h1v1h-1z` : "")).join(""));
  svg.append(path);
  document.querySelector(".qr").append(svg);
}

function connect() {
  const ws = new WebSocket(`${location.origin.replace("http", "ws")}/api/${computer.room}/ws`, ["relay", computer.secret]);
  ws.binaryType = "arraybuffer";
  // Some network proxies drop sockets that go quiet.
  const ping = setInterval(() => ws.readyState === 1 && ws.send("ping"), 30000);

  ws.onopen = () => { retry = 1000; show(); };
  ws.onmessage = async ({ data }) => {
    const answer = await receive(new Uint8Array(data, 4));
    if (ws.readyState === 1) ws.send(new Blob([data.slice(0, 4), answer]));
  };
  ws.onclose = () => {
    clearInterval(ping);
    show("lost");
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 15000);
  };
}

// The answer is sealed too, and names the message, so the phone knows that this
// computer opened it. Anything that can't be opened gets an empty answer. A file
// takes longer: the phone asks again until it hears "opened" or "failed".
async function receive(bytes) {
  try {
    const { code, meta, body, reply } = await computer.accept(bytes);
    if (!codes.includes(code)) codes.unshift(code);
    if (!seen.has(meta.id)) {
      if (meta.type === "photo") addPhoto(new Blob([body], { type: "image/jpeg" }), meta.name, code);
      seen.set(meta.id, meta.type === "file" ? addFile(meta, code) : null);
    }
    $("blocked").hidden = true;
    show();
    const file = await Promise.race([seen.get(meta.id), pause(15000).then(() => "opening")]);
    return await reply({ got: meta.id, file });
  } catch {
    $("blocked").hidden = false;
    return new Uint8Array();
  }
}

/* ---- what has arrived ---- */

function add(id, code) {
  const card = $(id).content.firstElementChild.cloneNode(true);
  card.querySelector(".from").textContent = code;
  $("list").prepend(card);
  document.title = ++count + " received";
  const reveal = () => { document.body.classList.add("items"); show(); };
  if (count > 1 || !document.startViewTransition) reveal();
  else document.startViewTransition(reveal).ready.catch(() => {});
  return sel => card.querySelector(sel);
}

function addPhoto(original, name, code) {
  const el = add("photo", code);
  let blob = original, turns = 0;
  unsaved.add(el);

  function draw() {
    URL.revokeObjectURL(el("a").href);
    el("img").src = el("a").href = URL.createObjectURL(blob);
    el("a").download = name;
    el("span").textContent = size(blob.size);
  }
  draw();

  el(".turn").onclick = async () => {
    turns = (turns + 1) % 4;
    blob = turns ? await encode(original, turns, "image/jpeg") : original;
    draw();
  };
  el(".copy").onclick = async () => {
    let said = "Copied";
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": encode(blob, 0, "image/png") })]);
      unsaved.delete(el);
    } catch { said = "Right-click the photo to copy"; }
    el(".copy").textContent = said;
    setTimeout(() => el(".copy").textContent = "Copy", 2500);
  };
  el("a").onclick = () => unsaved.delete(el);
}

// Opens the file right away. Resolves to "opened" or "failed" for the phone.
async function addFile(file, code) {
  const el = add("file", code);
  el(".name").textContent = file.name;
  el("span").textContent = "Opening…";
  try {
    const href = URL.createObjectURL(await openFile(file, part => el("span").textContent = `Opening… ${Math.round(part * 100)}%`));
    el("span").textContent = size(file.size);
    el(".get").hidden = false;
    el(".get").onclick = () => {
      Object.assign(document.createElement("a"), { href, download: file.name }).click();
      unsaved.delete(el);
    };
    unsaved.add(el);
    return "opened";
  } catch {
    el("span").textContent = "";
    el(".bad").textContent = "This file did not arrive intact, so it was not opened. Send it again from your phone.";
    return "failed";
  }
}

// Files are fetched still sealed and opened here, one piece at a time.
async function openFile(file, progress, tries = 3) {
  try { return await openOnce(file, progress); }
  catch (err) {
    if (tries === 1) throw err;
    await pause(1000);
    return openFile(file, progress, tries - 1);
  }
}

async function openOnce({ file, key, size }, progress) {
  const r = await fetch(`/api/${computer.room}/files/${file}`, { headers: { Authorization: "Bearer " + computer.secret } });
  if (!r.ok) throw Error(r.status);

  const cipher = await fileCipher(key);
  const pieces = Math.ceil(size / FILE_CHUNK);
  const opened = [];
  let left = sealedSize(size), piece = new Uint8Array(Math.min(left, FILE_CHUNK + TAG)), filled = 0;

  const reader = r.body.getReader();
  try {
    for (let chunk; (chunk = (await reader.read()).value);) {
      while (chunk.length) {
        const take = chunk.subarray(0, piece.length - filled);
        if (!take.length) throw Error("too long");
        piece.set(take, filled);
        filled += take.length;
        left -= take.length;
        chunk = chunk.subarray(take.length);
        if (filled < piece.length) continue;
        // Blobs can live on disk, so a large file need not fit in memory.
        opened.push(new Blob([await cipher.open(piece, opened.length, opened.length === pieces - 1)]));
        progress(opened.length / pieces);
        piece = new Uint8Array(Math.min(left, FILE_CHUNK + TAG));
        filled = 0;
      }
    }
    if (opened.length !== pieces) throw Error("too short");
  } finally { reader.cancel().catch(() => {}); }
  return new Blob(opened, { type: "application/octet-stream" });
}

async function encode(blob, turns, type) {
  const im = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  [c.width, c.height] = turns % 2 ? [im.height, im.width] : [im.width, im.height];
  const g = c.getContext("2d");
  g.translate(c.width / 2, c.height / 2);
  g.rotate(turns * Math.PI / 2);
  g.drawImage(im, -im.width / 2, -im.height / 2);
  return new Promise(done => c.toBlob(done, type, 0.92));
}

function size(n) {
  const i = n < 1e6 ? 0 : n < 1e9 ? 1 : 2;
  return (n / 1024 ** (i + 1)).toFixed(i) + [" KB", " MB", " GB"][i];
}

// Asks before closing while something has been neither copied nor downloaded.
addEventListener("beforeunload", e => { if (unsaved.size) e.preventDefault(); });

/* ---- start ---- */

$("link").onclick = async () => {
  try { await navigator.clipboard.writeText(phoneLink()); $("link").textContent = "Link copied"; }
  catch { prompt("Copy this link and open it on your phone", phoneLink()); }
};

if (!globalThis.crypto?.subtle) show("insecure");
else {
  computer = await createComputer();
  drawCode();
  $("link").hidden = false;
  show();
  connect();
}
