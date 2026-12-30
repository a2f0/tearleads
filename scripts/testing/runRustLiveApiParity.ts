/**
 * Boots the real `@tearleads/api` Hono + PGlite + WebSocket `RealtimeGateway`
 * server on an ephemeral loopback port, provisions fresh test identities
 * (Alice with 2 enrolled devices and Bob in Alice's organization), runs the
 * `tearleads-native`, `tearleads-host`, `tearleads-cli`, and TypeScript
 * Protobuf live-API conformance/parity suites, and tears down cleanly on exit.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildUnifiedCargoBuildArgs,
  type RustLiveApiSuite,
  resolveRustLiveApiExecutables,
} from "./rustLiveApiSuites";

const STARTUP_TIMEOUT_MS = 30_000;
const SHUTDOWN_GRACE_MS = 3_000;
const REPO_ROOT = resolve(import.meta.dir, "..", "..");

type SpawnedProcess = Bun.Subprocess<"ignore", "inherit" | "pipe", "inherit">;

async function runCheckedCommand(
  cmd: string[],
  label: string,
  onSpawn: (proc: SpawnedProcess) => void,
  cwd: string = REPO_ROOT,
): Promise<void> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  onSpawn(proc);
  const code = await proc.exited;
  if (code !== 0 || proc.signalCode !== null) {
    throw new Error(
      proc.signalCode !== null
        ? `${label} terminated by ${proc.signalCode}`
        : `${label} failed (exit ${code})`,
    );
  }
}

async function prepareWorkspaceDependencies(
  onSpawn: (proc: SpawnedProcess) => void,
  checkCancelled: () => void,
): Promise<void> {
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
    checkCancelled();
    await runCheckedCommand(
      ["bun", "run", "--cwd", "packages/core", "build"],
      "build @tearleads/core",
      onSpawn,
    );
  }
  // Always ensure packages/core/pkg/native/<lib> is up to date (incremental
  // cargo build is a fast no-op when fresh) so TS conformance never runs
  // against a stale or missing native library.
  checkCancelled();
  await runCheckedCommand(
    ["bun", "run", "--cwd", "packages/core", "build:native"],
    "build tearleads-native shared library",
    onSpawn,
  );
  // Always ensure sqlite3mc wasm (SHA-256 cached) and rebuild @tearleads/client-sdk
  // fresh so packages/api never silently runs against stale SDK dist output.
  checkCancelled();
  await runCheckedCommand(
    ["bun", "run", "--cwd", "packages/sqlite-instance", "build"],
    "build @tearleads/sqlite-instance",
    onSpawn,
  );
  checkCancelled();
  await runCheckedCommand(
    ["bun", "run", "--cwd", "packages/client-sdk", "build"],
    "build @tearleads/client-sdk",
    onSpawn,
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

async function buildRustLiveApiSuites(
  onSpawn: (proc: Bun.Subprocess<"ignore", "pipe", "inherit">) => void,
): Promise<
  { readonly suite: RustLiveApiSuite; readonly executable: string }[]
> {
  const proc = Bun.spawn(buildUnifiedCargoBuildArgs(), {
    cwd: REPO_ROOT,
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  onSpawn(proc);
  const [stdout, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ]);
  if (exitCode !== 0 || proc.signalCode !== null) {
    throw new Error(
      `build Rust live-API test suites failed (exit ${exitCode})`,
    );
  }
  return resolveRustLiveApiExecutables(stdout);
}

function readTransparencyManifestFromProvision(provisionFile: string): string {
  const parsed = JSON.parse(readFileSync(provisionFile, "utf8")) as {
    readonly transparencyTrustManifestJson?: unknown;
  };
  if (
    typeof parsed.transparencyTrustManifestJson !== "string" ||
    parsed.transparencyTrustManifestJson.length === 0
  ) {
    throw new Error(
      "provision.json is missing non-empty transparencyTrustManifestJson",
    );
  }
  return parsed.transparencyTrustManifestJson;
}

function spawnCompiledRustSuite(
  suite: RustLiveApiSuite,
  executable: string,
  apiOrigin: string,
  provisionFile: string,
  transparencyManifestJson: string,
  extraArgs: string[],
): Bun.Subprocess<"ignore", "inherit", "inherit"> {
  const crateDir = join(REPO_ROOT, "packages", "core", "crates", suite.pkg);
  return Bun.spawn(
    [executable, "--ignored", "--nocapture", "--test-threads=1", ...extraArgs],
    {
      cwd: crateDir,
      env: {
        ...process.env,
        CARGO_MANIFEST_DIR: crateDir,
        TEARLEADS_LIVE_API_ORIGIN: apiOrigin,
        TEARLEADS_LIVE_API_PROVISION_FILE: provisionFile,
        TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON: transparencyManifestJson,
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
  options: LiveApiRunnerOptions,
  builtSuites: readonly {
    readonly suite: RustLiveApiSuite;
    readonly executable: string;
  }[],
  onSpawn: (proc: Bun.Subprocess<"ignore", "inherit", "inherit">) => void,
): Promise<number> {
  const { cargoArgs, skipTs, tsOnly } = options;
  if (!tsOnly) {
    const transparencyManifestJson =
      readTransparencyManifestFromProvision(provisionFile);
    for (const { suite, executable } of builtSuites) {
      console.log(
        `Running ${suite.pkg} (${suite.targetFlag} ${suite.targetName})...`,
      );
      const code = await awaitSuiteProcess(
        spawnCompiledRustSuite(
          suite,
          executable,
          apiOrigin,
          provisionFile,
          transparencyManifestJson,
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
  const options = parseRunnerOptions(process.argv.slice(2));
  let activeProc: SpawnedProcess | undefined;
  let serverProc: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
  let receivedSignal: NodeJS.Signals | undefined;
  const checkCancelled = () => {
    if (receivedSignal) {
      throw new Error(`live-API runner interrupted by ${receivedSignal}`);
    }
  };
  const trackSpawn = (proc: SpawnedProcess) => {
    activeProc = proc;
    if (receivedSignal && proc.exitCode === null) {
      proc.kill(receivedSignal);
    }
  };
  const forwardSignal = (signal: NodeJS.Signals) => {
    receivedSignal = signal;
    if (activeProc && activeProc.exitCode === null) {
      activeProc.kill(signal);
    }
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill("SIGTERM");
    }
  };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);

  const tempRoot = mkdtempSync(join(tmpdir(), "tearleads-rust-live-api-"));
  let stdoutReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let drainPromise: Promise<void> | undefined;
  try {
    await prepareWorkspaceDependencies(trackSpawn, checkCancelled);
    checkCancelled();
    const builtSuites = options.tsOnly
      ? []
      : await buildRustLiveApiSuites(trackSpawn);
    checkCancelled();

    const provisionFile = join(tempRoot, "provision.json");
    const serverScript = join(
      REPO_ROOT,
      "packages",
      "api",
      "test",
      "helpers",
      "rustLiveApiParityServer.ts",
    );
    serverProc = Bun.spawn(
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

    stdoutReader = serverProc.stdout.getReader();
    const apiOrigin = await waitForReadyOrigin(
      stdoutReader,
      STARTUP_TIMEOUT_MS,
    );
    // Keep draining stdout so the server never stalls on a full OS pipe buffer.
    drainPromise = drainReaderInBackground(stdoutReader);

    process.exitCode = await runLiveApiSuites(
      apiOrigin,
      provisionFile,
      options,
      builtSuites,
      trackSpawn,
    );
  } finally {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
    if (serverProc) {
      await stopServerProcess(serverProc);
    }
    if (drainPromise) {
      await drainPromise;
    } else if (stdoutReader) {
      await stdoutReader.cancel().catch(() => undefined);
      stdoutReader.releaseLock();
    }
    rmSync(tempRoot, { force: true, recursive: true });
  }
}

await main();
