import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the real Worker locally, with its own empty storage.
export async function startWorker(port, ...flags) {
  const store = await mkdtemp(join(tmpdir(), "relay-"));
  const child = spawn("npx", ["wrangler", "dev", "--port", port, "--inspector-port", port + 1000, "--persist-to", store, ...flags], {
    detached: true,
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" }
  });
  let log = "";
  child.stdout.on("data", d => log += d);
  child.stderr.on("data", d => log += d);
  const stop = async () => {
    const gone = new Promise(ok => child.once("exit", ok));
    try { process.kill(-child.pid, "SIGINT"); await Promise.race([gone, new Promise(ok => setTimeout(ok, 5000))]); } catch {}
    await rm(store, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  const url = `http://localhost:${port}`;
  for (let i = 0; i < 60; i++) {
    if (await fetch(url, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) return { url, store, stop };
    await new Promise(ok => setTimeout(ok, 500));
  }
  await stop();
  throw Error("The Worker did not start:\n" + log);
}
