# End-to-end encrypted photo relay, in UAB Medicine style

## Why

The relay moves clinical photos from a phone to a computer. Today the server
handles every photo and file in readable form, the page shows a random
background color, and nothing on screen tells the user the transfer is safe.

## Goals

- Photos, files and filenames are encrypted on the phone and can be opened only
  by the computer whose code was scanned.
- Both screens say "Verified", with a matching code, only after a real encrypted
  exchange succeeds. If it fails, nothing is sent. There is no unencrypted path.
- Holding the phone link is not enough to open photos or to pose as the computer.
- Tests capture what leaves the phone and prove it is unreadable.
- The look follows the UAB Medicine brand guide.

Non-goals: accounts, an audit log, saving photos, EHR integration.

Anti-goals: claiming HIPAA compliance, or looking like an official UAB site.

## Constraints

- It deploys as it does now: merge, and Cloudflare builds from `wrangler.toml`.
- What stays: seven photo sizes, rotate, black and white, copy, download, files,
  several phones per computer, reconnecting after a dropout.

## Approaches

1. **Secret key in the QR code.** Simplest, but anyone who copies the link can
   open the photos.
2. **Public key in the QR code (chosen).** The computer's private key never
   leaves its tab, so the link can send but cannot open. Cost: a slightly denser
   code.
3. **Peer to peer (WebRTC).** No relay at all, but hospital networks often block
   it, and the fallback is a relay anyway.

## Design

**Link.** `/u/<room>#<public key>`. Browsers do not send the part after `#`.

**Room.** The computer makes a random secret. The room is a hash of that secret,
so the server can check who owns a room without storing anything, and the phone
link does not reveal the secret.

**Keys.** ECDH on P-256, with a fresh key pair per computer tab and per phone
page. HKDF-SHA-256 derives one AES-256-GCM key per direction, plus the
six-character code. P-256 is used because every current browser supports it.

**Relay.** The phone posts one opaque message. The server passes it to the
computer and returns the computer's opaque answer. The server cannot tell a
greeting from a photo. The phone counts an item as sent only when the answer
decrypts and names the message it sent. Repeats are acknowledged, not added.

**Files.** Each file gets its own key, sent inside an encrypted message. It is
encrypted in 8 MiB pieces that cannot be reordered, dropped or cut short. R2
holds only those pieces, for at most 24 hours, unfinished uploads included.
The computer fetches and opens a file as soon as it arrives, and the phone says
"Sent" only after that. Files are decrypted in the browser, so the size limit is
what testing supports: 1 GB.

**Losing work.** Nothing is kept once the computer's page closes. The page says
so, and the browser asks first while anything is neither copied nor downloaded.

**Pages.** Static files with no inline script, under a strict content security
policy. No third-party requests.

**Look.** Source: https://www.uab.edu/brandguide/uab-medicine/colors and
`/fonts`. White page, UAB Green `#1a5632` as the main color, Dragon's Lair Green
`#033319` for headings, guide neutrals, highlight tints for status, accents under
10%. Aktiv Grotesk where installed, otherwise Arial, the guide's substitute.
Squared edges, rules and white space. WCAG AA contrast. All values sit in one
block of `public/app.css`.

UAB's [web branding rules](https://www.uab.edu/marcomm/services/web/web-branding-guidelines)
reserve its brand elements for sites it hosts, so the page carries no UAB name,
logo or green header bar.

## Known limits, stated on the page or in the README

- Cloudflare still sees sizes, times and IP addresses.
- Whoever controls the Cloudflare account or this code could change the page.
- Encryption does not replace a business associate agreement.
