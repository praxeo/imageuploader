// End-to-end encryption shared by the computer page, the phone page, the Worker
// (for roomFor only) and the tests. Built entirely on the platform's WebCrypto.
//
// The computer makes a key pair and puts the public half in the QR code, after
// the "#", which browsers never send to a server. Each phone page makes its own
// key pair. Both sides then reach the same secrets without anyone in between
// being able to: the server sees only sealed bytes.

export const FILE_CHUNK = 8 * 1024 * 1024;
export const TAG = 16; // bytes AES-GCM adds to whatever it seals
export const FILE_MAX = 1024 ** 3;
export const sealedSize = size => size + Math.ceil(size / FILE_CHUNK) * TAG;

const IV = 12;
const POINT = 65; // an uncompressed P-256 public key
const CURVE = { name: "ECDH", namedCurve: "P-256" };
const CODE_LETTERS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O or 1/I

const text = new TextEncoder();
const random = n => crypto.getRandomValues(new Uint8Array(n));

function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const toText = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromText = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

/* ---- sealing ---- */

async function seal(key, bytes) {
  const iv = random(IV);
  return join(iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes)));
}

async function open(key, bytes) {
  const iv = bytes.subarray(0, IV);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, bytes.subarray(IV)));
}

// A message is a small JSON header followed by raw bytes.
function pack(meta, body) {
  const head = text.encode(JSON.stringify(meta));
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, head.length);
  return join(size, head, body);
}

function unpack(bytes) {
  const end = 4 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  return { meta: JSON.parse(new TextDecoder().decode(bytes.subarray(4, end))), body: bytes.slice(end) };
}

/* ---- agreeing on keys ---- */

async function keyPair() {
  const pair = await crypto.subtle.generateKey(CURVE, false, ["deriveBits"]);
  return { priv: pair.privateKey, pub: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}

// Both public keys feed the derivation, so the result belongs to this pair only.
async function agree(priv, theirs, computerPub, phonePub) {
  const peer = await crypto.subtle.importKey("raw", theirs, CURVE, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, priv, 256);
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits", "deriveKey"]);
  const hkdf = use => ({ name: "HKDF", hash: "SHA-256", salt: join(computerPub, phonePub), info: text.encode("photo-relay 1 " + use) });
  const aes = use => crypto.subtle.deriveKey(hkdf(use), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);

  const pick = [...new Uint8Array(await crypto.subtle.deriveBits(hkdf("code"), base, 48))].map(b => CODE_LETTERS[b % 32]).join("");
  return {
    toComputer: await aes("to computer"),
    toPhone: await aes("to phone"),
    code: pick.slice(0, 3) + "-" + pick.slice(3)
  };
}

/* ---- the two ends ---- */

// The room is a hash of a secret only the computer holds, so the server can check
// who owns a room, and someone holding the phone's link cannot claim it.
export async function roomFor(secret) {
  const hash = await crypto.subtle.digest("SHA-256", text.encode("photo-relay room " + secret));
  return toText(new Uint8Array(hash)).slice(0, 16);
}

export async function createComputer() {
  const { priv, pub } = await keyPair();
  const secret = toText(random(32));
  const phones = new Map();

  return {
    secret,
    room: await roomFor(secret),
    key: toText(pub),

    // Throws unless the message was sealed for this computer and arrived intact.
    async accept(bytes) {
      const phonePub = bytes.slice(0, POINT);
      const id = toText(phonePub);
      const keys = phones.get(id) || await agree(priv, phonePub, pub, phonePub);
      const message = unpack(await open(keys.toComputer, bytes.subarray(POINT)));
      phones.set(id, keys);
      return { ...message, code: keys.code, reply: obj => seal(keys.toPhone, text.encode(JSON.stringify(obj))) };
    }
  };
}

// Throws if the key from the link is missing or damaged.
export async function createPhone(key) {
  const computerPub = fromText(key);
  const { priv, pub } = await keyPair();
  const keys = await agree(priv, computerPub, computerPub, pub);

  return {
    code: keys.code,
    async seal(meta, body = new Uint8Array()) { return join(pub, await seal(keys.toComputer, pack(meta, body))); },
    async open(bytes) { return JSON.parse(new TextDecoder().decode(await open(keys.toPhone, bytes))); }
  };
}

/* ---- large files ---- */

export const newFileKey = () => toText(random(32));

// Each file has its own key, so a piece's position can serve as its nonce. That
// position, and whether it is the last piece, are checked when it is opened:
// pieces cannot be reordered, dropped or cut off the end.
export async function fileCipher(fileKey) {
  const key = await crypto.subtle.importKey("raw", fromText(fileKey), "AES-GCM", false, ["encrypt", "decrypt"]);
  const spot = (index, last) => {
    const iv = new Uint8Array(IV);
    new DataView(iv.buffer).setUint32(0, index);
    iv[IV - 1] = last ? 1 : 0;
    return { name: "AES-GCM", iv };
  };
  return {
    seal: (bytes, index, last) => crypto.subtle.encrypt(spot(index, last), key, bytes),
    open: (bytes, index, last) => crypto.subtle.decrypt(spot(index, last), key, bytes)
  };
}
