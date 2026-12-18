/**
 * Boots the real `@tearleads/api` Hono + PGlite + WebSocket `RealtimeGateway`
 * server on an ephemeral loopback port, provisions fresh test identities
 * (Alice with 2 enrolled devices and Bob in Alice's organization), runs the
 * `tearleads-native`, `tearleads-host`, `tearleads-cli`, and TypeScript
 * Protobuf live-API conformance/parity suites, and tears down cleanly on exit.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const STARTUP_TIMEOUT_MS = 30_000;
const SHUTDOWN_GRACE_MS = 3_000;
const REPO_ROOT = resolve(import.meta.dir, "..", "..");

async function runCheckedCommand(
  cmd: string[],
  label: string,
  cwd: string = REPO_ROOT,
): Promise<void> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`${label} failed (exit ${code})`);
  }
}

async function prepareWorkspaceDependencies(): Promise<void> {
  const coreWasm = join(
    REPO_ROOT,
    "packages",
    "core",
    "pkg",
    "tearleads_wasm_bg.wasm",
  );
  const engineWasm = join(
    REPO_ROOT,
    "packages",
    "core",
    "pkg",
    "engine",
    "tearleads_engine_wasm.wasm",
  );
  if (!existsSync(coreWasm) || !existsSync(engineWasm)) {
    await runCheckedCommand(
      ["bun", "run", "--cwd", "packages/core", "build"],
      "build @tearleads/core",
    );
  }
  // Always ensure packages/core/pkg/native/<lib> is up to date (incremental
  // cargo build is a fast no-op when fresh) so TS conformance never runs
  // against a stale or missing native library.
  await runCheckedCommand(
    ["bun", "run", "--cwd", "packages/core", "build:native"],
    "build tearleads-native shared library",
  );
  // Always ensure sqlite3mc wasm (SHA-256 cached) and rebuild @tearleads/client-sdk
  // fresh so packages/api never silently runs against stale SDK dist output.
  await runCheckedCommand(
    ["bun", "run", "--cwd", "packages/sqlite-instance", "build"],
    "build @tearleads/sqlite-instance",
  );
  await runCheckedCommand(
    ["bun", "run", "--cwd", "packages/client-sdk", "build"],
    "build @tearleads/client-sdk",
  );
}

async function waitForReadyOrigin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<{
      done: true;
      value: undefined;
      timedOut: true;
    }>((res) => {
      timer = setTimeout(
        () => res({ done: true, value: undefined, timedOut: true }),
        remaining,
      );
    });
    const readPromise = reader.read();
    // Prevent an unhandled rejection if the timeout wins and `finally` cancels the reader.
    readPromise.catch(() => undefined);
    const next = await Promise.race([readPromise, timeoutPromise]).finally(
      () => {
        if (timer !== undefined) clearTimeout(timer);
      },
    );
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
    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const trimmed = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (trimmed.startsWith("READY ")) {
        const origin = trimmed.slice("READY ".length).trim();
        if (origin.startsWith("http://127.0.0.1:")) {
          return origin;
        }
      }
      newlineIdx = buffer.indexOf("\n");
    }
  }
  throw new Error(
    "Timed out waiting for READY handshake from live API parity server",
  );
}

async function drainReaderInBackground(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    // Ignore pipe close errors during server shutdown.
  } finally {
    reader.releaseLock();
  }
}

async function stopServerProcess(
  proc: Bun.Subprocess<"ignore", "pipe", "inherit">,
): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>((res) => {
      timer = setTimeout(() => res(false), SHUTDOWN_GRACE_MS);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
  if (!exited && proc.exitCode === null) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

function spawnCargoLiveApiTests(
  pkg: string,
  targetFlag: "--test" | "--bin",
  testTarget: string,
  apiOrigin: string,
  provisionFile: string,
  extraArgs: string[],
): Bun.Subprocess<"ignore", "inherit", "inherit"> {
  return Bun.spawn(
    [
      "cargo",
      "test",
      "--manifest-path",
      "packages/core/Cargo.toml",
      "-p",
      pkg,
      targetFlag,
      testTarget,
      "--",
      "--ignored",
      "--nocapture",
      "--test-threads=1",
      ...extraArgs,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TEARLEADS_LIVE_API_ORIGIN: apiOrigin,
        TEARLEADS_LIVE_API_PROVISION_FILE: provisionFile,
      },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
}

function spawnTsLiveApiConformance(
  apiOrigin: string,
  provisionFile: string,
): Bun.Subprocess<"ignore", "inherit", "inherit"> {
  return Bun.spawn(
    ["bun", "test", "packages/core/src/protoLiveApiConformance.test.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TEARLEADS_LIVE_API_ORIGIN: apiOrigin,
        TEARLEADS_LIVE_API_PROVISION_FILE: provisionFile,
      },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
}

interface LiveApiRunnerOptions {
  readonly cargoArgs: string[];
  readonly skipTs: boolean;
  readonly tsOnly: boolean;
}

function parseRunnerOptions(rawArgs: readonly string[]): LiveApiRunnerOptions {
  let skipTs = false;
  let tsOnly = false;
  const cargoArgs: string[] = [];
  for (const arg of rawArgs) {
    if (arg === "--skip-ts") {
      skipTs = true;
    } else if (arg === "--ts-only") {
      tsOnly = true;
    } else {
      cargoArgs.push(arg);
    }
  }
  if (skipTs && tsOnly) {
    throw new Error("Cannot pass both --skip-ts and --ts-only");
  }
  return { cargoArgs, skipTs, tsOnly };
}

async function awaitSuiteProcess(
  proc: Bun.Subprocess<"ignore", "inherit", "inherit">,
  onSpawn: (proc: Bun.Subprocess<"ignore", "inherit", "inherit">) => void,
): Promise<number> {
  onSpawn(proc);
  const exitCode = await proc.exited;
  if (exitCode !== 0) return exitCode;
  return proc.signalCode !== null ? 1 : 0;
}

async function runLiveApiSuites(
  apiOrigin: string,
  provisionFile: string,
  rawArgs: string[],
  onSpawn: (proc: Bun.Subprocess<"ignore", "inherit", "inherit">) => void,
): Promise<number> {
  const { cargoArgs, skipTs, tsOnly } = parseRunnerOptions(rawArgs);
  const suites: readonly [string, "--test" | "--bin", string][] = [
    ["tearleads-native", "--test", "conformance_live_api"],
    ["tearleads-host", "--test", "live_api_parity"],
    ["tearleads-cli", "--test", "live_api_cli"],
    ["tearleads-cli", "--bin", "tearleads"],
  ];
  if (!tsOnly) {
    for (const [pkg, targetFlag, testTarget] of suites) {
      const code = await awaitSuiteProcess(
        spawnCargoLiveApiTests(
          pkg,
          targetFlag,
          testTarget,
          apiOrigin,
          provisionFile,
          cargoArgs,
        ),
        onSpawn,
      );
      if (code !== 0) return code;
    }
  }
  const runTs = tsOnly || (!skipTs && cargoArgs.length === 0);
  if (runTs) {
    return awaitSuiteProcess(
      spawnTsLiveApiConformance(apiOrigin, provisionFile),
      onSpawn,
    );
  }
  console.log(
    skipTs
      ? "Skipping TS protoLiveApiConformance.test.ts (--skip-ts)."
      : "Skipping TS protoLiveApiConformance.test.ts because Cargo test filter arguments were provided (pass --ts-only to run the TS suite alone).",
  );
  return 0;
}

async function main(): Promise<void> {
  await prepareWorkspaceDependencies();
  const tempRoot = mkdtempSync(join(tmpdir(), "tearleads-rust-live-api-"));
  const provisionFile = join(tempRoot, "provision.json");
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
      env: {
        ...process.env,
        API_DATABASE: "memory",
        BLOB_OBJECT_STORE: "memory",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    },
  );

  let cargoProc: Bun.Subprocess<"ignore", "inherit", "inherit"> | undefined;
  const forwardSignal = (signal: NodeJS.Signals) => {
    if (cargoProc && cargoProc.exitCode === null) {
      cargoProc.kill(signal);
    }
    if (serverProc.exitCode === null) {
      serverProc.kill("SIGTERM");
    }
  };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);

  const stdoutReader = serverProc.stdout.getReader();
  let drainPromise: Promise<void> | undefined;
  try {
    const apiOrigin = await waitForReadyOrigin(
      stdoutReader,
      STARTUP_TIMEOUT_MS,
    );
    // Keep draining stdout so the server never stalls on a full OS pipe buffer.
    drainPromise = drainReaderInBackground(stdoutReader);

    process.exitCode = await runLiveApiSuites(
      apiOrigin,
      provisionFile,
      process.argv.slice(2),
      (proc) => {
        cargoProc = proc;
      },
    );
  } finally {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
    await stopServerProcess(serverProc);
    if (drainPromise) {
      await drainPromise;
    } else {
      await stdoutReader.cancel().catch(() => undefined);
      stdoutReader.releaseLock();
    }
    rmSync(tempRoot, { force: true, recursive: true });
  }
}

await main();
