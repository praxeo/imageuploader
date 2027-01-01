import { createPhone, fileCipher, newFileKey, sealedSize, FILE_CHUNK, FILE_MAX } from "./crypto.js";

const $ = id => document.getElementById(id);
const api = "/api/" + location.pathname.split("/")[2];
const NOT_LINKED = "Your computer isn’t connected. Open the page there and scan its code again.";
const NO_ANSWER = "Your computer isn’t answering. Wake it up, then try again.";
const OFFLINE = "No connection. Check your signal, then try again.";
const UNSAFE = "Sending is blocked. Scan the code on your computer again.";

// Largest side in pixels, byte budget, and JPEG quality range for each size.
const SIZES = {
  nano:     { px: 360,      max:   20 * 1024, low: 0.20, high: 0.55 },
  tiny:     { px: 480,      max:   40 * 1024, low: 0.25, high: 0.60 },
  xsmall:   { px: 640,      max:   90 * 1024, low: 0.35, high: 0.70 },
  small:    { px: 1024,     max:  200 * 1024, low: 0.40, high: 0.75 },
  medium:   { px: 1800,     max:  750 * 1024, low: 0.50, high: 0.85 },
  large:    { px: 2400,     max: 2048 * 1024, low: 0.55, high: 0.92 },
  original: { px: Infinity, max: 2867 * 1024, low: 0.88, high: 0.98 }
};

let phone, state = "checking", items = [], busy = false, failed = "", run = 0;

/* ---- the link to the computer ---- */

const SAY = {
  checking: ["Checking the connection…", "\u00a0"],
  ok: ["Verified", "Your computer should show this code."],
  gone: ["Not connected", "Open the page on your computer and scan its code again."],
  unsafe: ["Couldn’t verify your computer", UNSAFE],
  broken: ["This link is incomplete", "Scan the code on your computer again."],
  insecure: ["This browser can’t encrypt", "Scan the code with a current browser."]
};

function show(next) {
  if (state === "unsafe") next = "unsafe"; // stays blocked until a new scan
  document.body.classList.remove(state);
  document.body.classList.add(state = next);
  [$("head").textContent, $("sub").textContent] = SAY[state];
  $("code").textContent = state === "ok" ? phone.code : "";
}

async function call(path, init, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(api + path, init).catch(() => null);
    if (r?.ok) return r;
    if (r?.status === 504) { show("gone"); throw Error(NO_ANSWER); } // it has already waited
    // The signal may come back, and the computer reconnects by itself, so give them a moment.
    // Repeats are safe: the bytes are the same, and the computer ignores what it already has.
    if (attempt >= tries || !(!r || r.status === 409 || r.status > 499)) {
      if (r?.status === 409) show("gone");
      throw Error(!r ? OFFLINE : r.status === 409 ? NOT_LINKED : await r.text());
    }
    await new Promise(ok => setTimeout(ok, attempt * 1000));
  }
}

// Seals a message for the computer. It counts as delivered only if the answer
// was sealed by that computer and names this message.
async function deliver(meta, body, tries) {
  const r = await call("/send", { method: "POST", body: await phone.seal(meta, body) }, tries);
  const bytes = await r.arrayBuffer().catch(() => { throw Error(OFFLINE); });
  const answer = await phone.open(new Uint8Array(bytes)).catch(() => null);
  if (answer?.got !== meta.id) { show("unsafe"); throw Error(UNSAFE); }
  show("ok");
  return answer;
}

const greet = tries => deliver({ id: crypto.randomUUID(), type: "hello" }, undefined, tries);

document.addEventListener("visibilitychange", () => {
  if (phone && !document.hidden && !busy) greet(1).catch(() => state === "unsafe" || show("gone")).then(render);
});

/* ---- choosing ---- */

function add(files, photo) {
  items.filter(it => it.sent).forEach(remove);
  failed = "";
  for (const file of files) {
    const li = $("item").content.firstElementChild.cloneNode(true);
    const it = { id: crypto.randomUUID(), file, photo, li, turns: 0 };
    const top = document.createElement(photo ? "img" : "div");
    if (!photo) {
      li.className = "file";
      top.className = "name";
      top.textContent = file.name;
      li.querySelector(".turn").remove();
      if (!file.size) it.error = "This file is empty.";
      if (file.size > FILE_MAX) it.error = `Files can be up to ${size(FILE_MAX)}.`;
    }
    li.prepend(top);
    li.querySelector(".drop").onclick = () => { remove(it); render(); };
    if (photo) li.querySelector(".turn").onclick = () => { it.turns = (it.turns + 1) % 4; it.blob = null; prepare(); };
    items.push(it);
    $("items").append(li);
  }
  prepare();
}

function remove(it) {
  items = items.filter(x => x !== it);
  if (it.photo) URL.revokeObjectURL(it.li.firstChild.src);
  it.li.remove();
}

for (const id of ["photos", "files"]) $(id).onchange = e => {
  const picked = [...e.target.files];
  e.target.value = "";
  add(picked, id === "photos");
};
$("size").onchange = $("gray").onchange = () => {
  for (const it of items) if (it.photo && !it.sent) it.blob = it.error = null;
  prepare();
};

/* ---- shrinking ---- */

const waiting = () => items.filter(it => !it.sent && !it.error);
const unshrunk = () => waiting().find(it => it.photo && !it.blob);

// Every change restarts the run, so a slow photo can't land with old settings.
async function prepare() {
  const mine = ++run;
  render();
  for (let it; mine === run && (it = unshrunk()); render()) {
    let blob = null;
    try { blob = await shrink(it.file, SIZES[$("size").value], it.turns, $("gray").checked); } catch {}
    if (mine !== run) return;
    if (!blob) { it.error = it.file.name + " can’t be read as a photo. Send it with Choose files."; continue; }
    it.blob = blob;
    it.id = crypto.randomUUID(); // a changed picture is a new message, not a repeat
    const img = it.li.firstChild;
    URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(blob);
    img.alt = it.file.name;
  }
}

async function shrink(file, { px, max, low, high }, turns, gray) {
  const img = new Image();
  img.src = URL.createObjectURL(file);
  try { await img.decode(); } finally { URL.revokeObjectURL(img.src); }

  const c = document.createElement("canvas");
  const g = c.getContext("2d", { alpha: false });
  const jpeg = q => new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(Error("encode")), "image/jpeg", q));

  let scale = Math.min(1, px / Math.max(img.naturalWidth, img.naturalHeight));
  for (let round = 0; round < 8; round++, scale *= 0.85) {
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    [c.width, c.height] = turns % 2 ? [h, w] : [w, h];
    g.translate(c.width / 2, c.height / 2);
    g.rotate(turns * Math.PI / 2);
    g.drawImage(img, -w / 2, -h / 2, w, h);
    if (gray) { // Safari ignores canvas filters; blending out the color works everywhere.
      g.globalCompositeOperation = "saturation";
      g.fillStyle = "#000";
      g.fillRect(-w / 2, -h / 2, w, h);
    }

    let best = await jpeg(low);
    if (best.size > max) continue;
    for (let i = 0, lo = low, hi = high; i < 8; i++) {
      const q = (lo + hi) / 2, b = await jpeg(q);
      if (b.size > max) hi = q; else { best = b; lo = q; }
    }
    return best;
  }
  throw Error("too big");
}

/* ---- sending ---- */

async function sendPhoto({ id, file, blob }) {
  const base = file.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "photo";
  const name = base + "-" + new Date().toISOString().replace(/[:.]/g, "-") + ".jpg";
  await deliver({ id, type: "photo", name }, new Uint8Array(await blob.arrayBuffer()));
}

// The pieces are stored sealed; the key to them travels in a sealed message.
async function sendFile(it) {
  const { file } = it, key = newFileKey(), cipher = await fileCipher(key), parts = [];
  const { id } = await (await call("/files", { method: "POST", body: JSON.stringify({ size: sealedSize(file.size) }) })).json();
  for (let at = 0; at < file.size; at += FILE_CHUNK) {
    const piece = await file.slice(at, at + FILE_CHUNK).arrayBuffer().catch(() => { throw Error(file.name + " could not be read."); });
    const body = await cipher.seal(piece, parts.length, at + FILE_CHUNK >= file.size);
    parts.push(await (await call(`/files/${id}/${parts.length + 1}`, { method: "PUT", body })).json());
    it.done = Math.min(1, (at + FILE_CHUNK) / file.size);
    render();
  }
  await call(`/files/${id}`, { method: "POST", body: JSON.stringify({ parts }) });

  // Not sent until the computer has fetched and opened it; until then, keep asking.
  for (let result; result !== "opened";) {
    it.checking = true;
    render();
    result = (await deliver({ id: it.id, type: "file", file: id, key, name: file.name, size: file.size })).file;
    if (result === "failed") {
      it.id = crypto.randomUUID();
      throw Error(file.name + " did not arrive intact. Try again.");
    }
  }
}

$("send").onclick = async () => {
  busy = true;
  failed = "";
  render();
  try {
    if (state !== "ok") await greet(); // nothing leaves until the computer has answered
    for (const it of waiting()) {
      it.sending = true;
      it.done = 0;
      it.checking = false;
      render();
      try { await (it.photo ? sendPhoto(it) : sendFile(it)); it.sent = true; }
      finally { it.sending = false; }
    }
  } catch (err) { failed = err.message; }
  busy = false;
  render();
};

/* ---- drawing ---- */

function size(n) {
  const i = n < 1e6 ? 0 : n < 1e9 ? 1 : 2;
  return (n / 1024 ** (i + 1)).toFixed(i) + [" KB", " MB", " GB"][i];
}
function tally(list) {
  const p = list.filter(it => it.photo).length, f = list.length - p;
  const some = (n, word) => n ? [n + " " + word + (n > 1 ? "s" : "")] : [];
  return [...some(p, "photo"), ...some(f, "file")].join(" and ");
}

function render() {
  for (const it of items) {
    const line = it.li.querySelector(".state");
    line.classList.toggle("bad", Boolean(it.error));
    line.textContent = it.error || (it.sent ? "Sent" : it.checking && it.sending ? "Opening on your computer…" : it.sending ? "Sending…" + (it.done ? " " + Math.round(it.done * 100) + "%" : "")
      : it.photo ? it.blob ? size(it.blob.size) : "Shrinking…" : size(it.file.size));
    for (const b of it.li.querySelectorAll("button")) b.hidden = Boolean(it.sent || (it.error && b.className === "turn"));
  }
  const left = waiting(), sent = items.filter(it => it.sent);
  document.body.classList.toggle("picked", left.length > 0);
  $("ui").inert = busy;
  $("opts").hidden = !left.some(it => it.photo) && !items.some(it => it.photo && it.error);
  $("foot").hidden = !left.length && !sent.length;
  $("msg").textContent = failed || (left.length ? "" : "Sent " + tally(sent) + " to your computer.");
  $("msg").className = failed ? "bad" : "";
  $("send").hidden = !left.length;
  $("send").disabled = busy || state === "unsafe" || Boolean(unshrunk());
  $("send").textContent = busy ? "Sending " + tally(left) + "…" : unshrunk() ? "Getting ready…" : failed ? "Try again" : "Send " + tally(left);
}

/* ---- start ---- */

if (!globalThis.crypto?.subtle) show("insecure");
else {
  phone = await createPhone(location.hash.slice(1)).catch(() => null);
  if (!phone) show("broken");
  else await greet(1).catch(() => state === "unsafe" || show("gone"));
  render();
}
