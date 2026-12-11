/**
 * Boots the real `@tearleads/api` Hono + PGlite + WebSocket `RealtimeGateway`
 * server on an ephemeral loopback port, provisions fresh test identities
 * (Alice with 2 enrolled devices and Bob in Alice's organization), runs the
 * `tearleads-host` live-API parity Rust integration suite, and tears down
 * the server and temporary credentials cleanly on exit.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const STARTUP_TIMEOUT_MS = 30_000;
const SHUTDOWN_GRACE_MS = 3_000;
const REPO_ROOT = resolve(import.meta.dir, "..", "..");

async function ensureClientSdkBuilt(): Promise<void> {
  const sdkEntry = join(
    REPO_ROOT,
    "packages",
    "client-sdk",
    "dist",
    "index.js",
  );
  if (existsSync(sdkEntry)) return;
  const buildProc = Bun.spawn(
    [
      "bunx",
      "--no-install",
      "turbo",
      "run",
      "build",
      "--filter=@tearleads/client-sdk",
    ],
    {
      cwd: REPO_ROOT,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const code = await buildProc.exited;
  if (code !== 0) {
    throw new Error(`Failed to build @tearleads/client-sdk (exit ${code})`);
  }
}

async function waitForReadyOrigin(
  stdout: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<string> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined; timedOut: true }>((res) => {
          setTimeout(
            () => res({ done: true, value: undefined, timedOut: true }),
            remaining,
          );
        }),
      ]);
      if ("timedOut" in next) {
        throw new Error(
          `Live API parity server did not report READY within ${timeoutMs}ms`,
        );
      }
      if (next.done) {
        throw new Error(
          `Live API parity server exited before reporting READY (stdout: ${buffer.trim()})`,
        );
      }
      buffer += decoder.decode(next.value, { stream: true });
      for (const line of buffer.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("READY ")) {
          const origin = trimmed.slice("READY ".length).trim();
          if (origin.startsWith("http://127.0.0.1:")) {
            return origin;
          }
        }
      }
    }
    throw new Error(
      `Timed out waiting for READY handshake from live API parity server`,
    );
  } finally {
    reader.releaseLock();
  }
}

async function stopServerProcess(
  proc: Bun.Subprocess<"ignore", "pipe", "inherit">,
): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>((res) => {
      setTimeout(() => res(false), SHUTDOWN_GRACE_MS);
    }),
  ]);
  if (!exited && proc.exitCode === null) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

async function main(): Promise<void> {
  await ensureClientSdkBuilt();
  const extraCargoTestArgs = process.argv.slice(2);
  const workDir = mkdtempSync(join(tmpdir(), "tearleads-rust-live-api-"));
  const provisionFile = join(workDir, "provision.json");

  const serverScript = join(
    REPO_ROOT,
    "packages",
    "api",
    "test",
    "helpers",
    "rustLiveApiParityServer.ts",
  );
  const serverProc = Bun.spawn(
    ["bun", serverScript, "--provision-file", provisionFile],
    {
      cwd: REPO_ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      env: {
        ...process.env,
        API_DATABASE: "memory",
        BLOB_OBJECT_STORE: "memory",
      },
    },
  );

  try {
    const apiOrigin = await waitForReadyOrigin(
      serverProc.stdout,
      STARTUP_TIMEOUT_MS,
    );
    const cargoArgs = [
      "cargo",
      "test",
      "--manifest-path",
      join(REPO_ROOT, "packages", "core", "Cargo.toml"),
      "-p",
      "tearleads-host",
      "--test",
      "live_api_parity",
      "--",
      "--ignored",
      "--nocapture",
      "--test-threads=1",
      ...extraCargoTestArgs,
    ];
    const testProc = Bun.spawn(cargoArgs, {
      cwd: REPO_ROOT,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        TEARLEADS_LIVE_API_ORIGIN: apiOrigin,
        TEARLEADS_LIVE_API_PROVISION_FILE: provisionFile,
      },
    });
    const exitCode = await testProc.exited;
    process.exitCode = exitCode;
  } finally {
    await stopServerProcess(serverProc);
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
