# Encrypted Relay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Encrypt every photo and file end to end, prove it on screen, and restyle the pages to the UAB Medicine guide.

**Architecture:** One dependency-free crypto module is shared by both pages, the Worker and the tests. The Worker becomes a blind pipe plus encrypted R2 storage. Pages move from text imports to static assets so a strict content security policy applies.

**Tech Stack:** Cloudflare Workers, Durable Objects, R2, static assets, WebCrypto, vendored `uqr` 0.1.3, `node:test`, Playwright 1.63.0.

**Spec:** `docs/superpowers/specs/2027-01-01-encrypted-relay-design.md`

## Global Constraints

- No unencrypted path and no third-party requests from either page.
- No UAB name, logo or green header bar; no HIPAA claim.
- Photo messages stay under 3 MiB; file pieces are 8 MiB before encryption.
- All colors and fonts sit in the `:root` block of `public/app.css`.
- Text contrast is at least 4.5:1.

## Review Focus

- Same message delivered twice (retry or replay): the computer shows one photo.
- Server returns a made-up success: the phone must not say "Sent".
- Link missing or truncated after `#`: a plain "scan again" message, not a crash.
- Two phones on one computer: each has its own code, and both can send.
- Connection drops mid-session: the same phone can send again without rescanning.

---

### Task 1: Crypto module

**Files:** Create `public/crypto.js`. Test `test/crypto.test.js`.

**Produces:**
- `roomFor(secret: string): Promise<string>` (16 characters)
- `createComputer(): Promise<{ secret, room, key, accept(bytes) }>`; `accept` resolves to `{ code, meta, body, reply(obj): Promise<Uint8Array> }` and throws on anything it cannot verify
- `createPhone(key: string): Promise<{ code, seal(meta, body?): Promise<Uint8Array>, open(bytes): Promise<object> }>`
- `FILE_CHUNK = 8 * 1024 * 1024`, `TAG = 16`, `newFileKey(): string`, `fileCipher(key): Promise<{ seal(bytes, index, last), open(bytes, index, last) }>`

- [ ] Write failing tests: both sides get the same code; a photo round-trips; the sealed bytes hold neither the filename nor the photo; a flipped bit, a second computer, and a reply from a stranger are all rejected; swapped, dropped or cut file pieces are rejected; `roomFor(secret)` equals `room`; a bad key string throws.
- [ ] Run `node --test test/crypto.test.js`; expect failure, module not found.
- [ ] Implement, rerun, expect pass, commit.

### Task 2: Server as a blind pipe

**Files:** Rewrite `src/worker.js`. Modify `wrangler.toml`, `package.json`. Create `.gitignore`, `test/helpers.js`. Delete `src/*.html` in Task 3. Test `test/server.test.js`.

**Consumes:** `roomFor`, `FILE_CHUNK`, `TAG`.

**Produces:** `GET /`, `GET /u/:room`, `GET /d/*` (redirects to `/`), and under `/api/:room`: `ws` (subprotocols `relay` and the secret), `POST send`, `POST files` `{size}` to `{id}`, `PUT files/:id/:part`, `POST files/:id` `{parts}`, `GET files/:id` (`Authorization: Bearer <secret>`).

Computer socket frames, both ways: 4-byte request number, then opaque bytes.

- [ ] Write failing tests: a wrong secret gets 403 on `ws` and on download; the right one connects; `send` returns the computer's answer unchanged; no computer gives 409; a body over 3 MiB gives 413; every page has the security headers; `/d/x` redirects.
- [ ] Run, expect failure; implement; expect pass; commit.

### Task 3: Pages

**Files:** Create `public/desktop.html`, `public/desktop.js`, `public/phone.html`, `public/phone.js`, `public/app.css`, `public/qr.js` (vendored). Delete `src/desktop.html`, `src/phone.html`. Test `test/app.test.js`.

- [ ] Write failing browser tests: codes match; a photo arrives; a 20 MiB file arrives byte for byte; nothing leaving the phone holds the filename or content; each Review Focus line; a tampered message is refused on both screens; the QR code decodes at both sizes; no console errors.
- [ ] Run, expect failure; implement with the UAB palette; expect pass; commit.
- [ ] Look at every state on desktop and phone screenshots and fix what reads badly. Measure contrast.
- [ ] Find the largest file size that works, set `MAX_FILE_BYTES`, and state it in the README.

### Task 4: Docs

**Files:** Modify `README.md`, `R2_SETUP.md`.

- [ ] Describe the protection, its limits and how to run the tests. Commit.
