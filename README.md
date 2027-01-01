# Photo Relay

Sends photos and files from a phone to a computer, end-to-end encrypted, over a
QR code. Runs on a Cloudflare Worker.

https://imageuploader.obert-john.workers.dev/

Open the site on a computer and scan the code with a phone. Both screens show
**Verified** and the same six-character code once an encrypted exchange has
worked. Photos go straight to the computer and are never stored. Other files, up
to 1 GB, are stored encrypted and deleted within 24 hours.

## How it is protected

- The computer makes a key pair when the page opens. The private key never
  leaves that tab. The QR code holds the public key, after the `#`, which
  browsers do not send to servers.
- The phone encrypts every photo, file and filename before sending it. The
  server passes along bytes it cannot read.
- The link can send to the computer. It cannot open anything or take the
  computer's place.
- The phone says "Sent" only after the computer proves that it opened that item.
  If a check fails, sending is blocked. There is no unencrypted fallback.

It uses the browser's own cryptography: ECDH on P-256, HKDF-SHA-256 and
AES-256-GCM, all in [public/crypto.js](public/crypto.js).

### What it does not do

- Cloudflare can still see sizes, times and IP addresses.
- Anyone who controls the Cloudflare account or this repository could change the
  page itself.
- It is not a HIPAA compliance claim. HHS treats a cloud provider that stores
  encrypted ePHI as a [business associate](https://www.hhs.gov/hipaa/for-professionals/special-topics/health-information-technology/cloud-computing/index.html)
  even without the key, and Cloudflare signs that agreement
  [only with Enterprise customers](https://www.cloudflare.com/trust-hub/compliance-resources/hipaa/).
- It is not an official UAB site. The colors and type follow the
  [UAB Medicine brand guide](https://www.uab.edu/brandguide/uab-medicine/colors);
  they all sit in the first block of [public/app.css](public/app.css).

## Tests

```
npm install
npm test
```

The tests run the real Worker and a real browser, record every byte sent to the
server, and check that no photo, file content, filename or key appears in it.
They also alter, replay and fake messages and check that each is refused.

## Deployment

Merging to the production branch deploys automatically through Cloudflare's Git
integration; `wrangler.toml` declares all bindings. The only manual step is
creating the private R2 bucket `imageuploader-files` once in the dashboard — see
[R2_SETUP.md](R2_SETUP.md).
