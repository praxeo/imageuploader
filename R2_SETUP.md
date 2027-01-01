# R2 file-transfer setup

The same phone page sends both photos and any other type of file:

1. Keep the Photo Relay page open on the computer.
2. Scan its QR code with the phone.
3. On the phone page, tap **Choose files**, pick one or more, and tap **Send**.
4. Each file appears on the computer with a **Download** button when its upload
   completes.

Files can be up to 1 GB. The phone encrypts them in 8 MiB pieces, so the bucket
holds only unreadable data, which is deleted within 24 hours. Photos never reach
the bucket.

## One-time Cloudflare dashboard setup

No local Wrangler installation is required:

1. Sign in to the Cloudflare dashboard.
2. Open **R2 Object Storage** and select **Create bucket**.
3. Create a private bucket named exactly **`imageuploader-files`**.
4. In **Workers & Pages**, select the `imageuploader` Worker and verify under
   **Settings > Builds** that it watches the intended production branch.
5. Merge the change. Cloudflare's Git integration deploys it automatically.

The committed `wrangler.toml` declares the `FILES` binding, so it does not need
to be added manually in the Worker settings. If a build cannot find the bucket,
confirm that the bucket is in the same Cloudflare account as the Worker and
retry the build from the Worker's **Deployments** page.
