import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { installWindowsRelease } from "./installWindowsRelease";

const [releaseTier, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  (releaseTier !== undefined &&
    releaseTier !== "staging" &&
    releaseTier !== "production")
)
  throw new Error("Usage: testWindowsPersistence.ts [staging|production]");

if (process.platform !== "win32") {
  throw new Error("The Electrobun persistence smoke test requires Windows.");
}

const packageDir = resolve(import.meta.dir, "..");
const devtoolsUrl = "http://127.0.0.1:9222/json";
const occupied = await fetch(devtoolsUrl, {
  signal: AbortSignal.timeout(1_000),
}).then(
  () => true,
  () => false,
);
if (occupied) throw new Error("CEF DevTools port 9222 is already in use.");

const smokeRoot = await mkdtemp(join(tmpdir(), "tearleads-cef-persistence-"));
const localAppData = join(smokeRoot, "local");
const firstState = join(smokeRoot, "first-state.json");
const environment = {
  ...process.env,
  NODE_ENV: "development",
  LOCALAPPDATA: localAppData,
  TEARLEADS_ELECTROBUN_PACKAGE_DIR: packageDir,
  ELECTROBUN_CEF_REMOTE_DEBUGGING_PORT: "9222",
};

async function buildApp(): Promise<string> {
  const build = Bun.spawn(["sh", "scripts/runElectronbun.sh", "build:dev"], {
    cwd: packageDir,
    env: environment,
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await build.exited) !== 0) throw new Error("Windows build failed.");

  const buildDir = join(packageDir, "build", `dev-win-${process.arch}`);
  const metadataFiles = Array.from(
    new Bun.Glob("**/build.json").scanSync({ cwd: buildDir, absolute: true }),
  );
  const [metadataPath] = metadataFiles;
  if (metadataFiles.length !== 1 || !metadataPath) {
    throw new Error("Expected one Windows app build.json.");
  }
  const metadata = await Bun.file(metadataPath).json();
  if (
    metadata.defaultRenderer !== "cef" ||
    !metadata.availableRenderers?.includes("cef")
  ) {
    throw new Error("The Windows build did not bundle and select CEF.");
  }
  return join(dirname(dirname(metadataPath)), "bin", "launcher.exe");
}

async function waitForDevtools(app: {
  readonly exitCode: number | null;
}): Promise<void> {
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (app.exitCode !== null) throw new Error("Electrobun exited at startup.");
    ready = await fetch(devtoolsUrl, {
      signal: AbortSignal.timeout(1_000),
    }).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) break;
    await Bun.sleep(200);
  }
  if (!ready) throw new Error("Timed out waiting for CEF DevTools.");
}

async function runRound(
  mode: "first" | "reopen",
  launcherPath: string,
): Promise<void> {
  const logPath = join(smokeRoot, `${mode}.log`);
  const logFd = openSync(logPath, "w");
  // Launch the completed bundle. `electrobun dev` rebuilds it and bypasses
  // packageElectrobunAssets.ts, which stages the native Rust library and
  // renderer assets.
  const app = Bun.spawn([launcherPath], {
    cwd: dirname(launcherPath),
    env: {
      ...environment,
      NODE_ENV: "production",
      // Release launchers hide child output unless console mode is requested.
      // Keep native CEF diagnostics available to this probe's log assertion.
      ELECTROBUN_CONSOLE: "1",
    },
    stdin: "ignore",
    stdout: logFd,
    stderr: logFd,
  });
  closeSync(logFd);

  let roundError: unknown = null;
  try {
    await waitForDevtools(app);
    const log = await Bun.file(logPath).text();
    if (!log.includes("[CEF] Remote debugging enabled on 127.0.0.1:9222")) {
      throw new Error("The Windows app did not launch the CEF renderer.");
    }

    const probe = Bun.spawn(
      [process.execPath, "scripts/probeCefPersistence.ts", mode, firstState],
      { cwd: packageDir, stdout: "pipe", stderr: "inherit" },
    );
    const output = await new Response(probe.stdout).text();
    if ((await probe.exited) !== 0) throw new Error(`${mode} probe failed.`);
    if (mode === "first") await Bun.write(firstState, output);
    else process.stdout.write(output);
  } catch (error) {
    process.stderr.write(await Bun.file(logPath).text());
    roundError = error;
  }
  if (app.exitCode === null) {
    // Close the actual app window, leaving the launcher alive to wait for CEF
    // to flush its profile and exit naturally.
    const close = Bun.spawn(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        join(packageDir, "scripts/closeWindowsApp.ps1"),
        "-AppProcessId",
        String(app.pid),
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    await close.exited;
    const deadline = Date.now() + 15_000;
    while (app.exitCode === null && Date.now() < deadline) {
      await Bun.sleep(100);
    }
    if (app.exitCode === null) {
      process.stderr.write(await Bun.file(logPath).text());
      const force = Bun.spawn(
        ["taskkill", "/PID", String(app.pid), "/T", "/F"],
        { stdout: "ignore", stderr: "inherit" },
      );
      await force.exited;
      await app.exited;
      throw new Error("Windows app did not exit after a graceful close.");
    }
  }
  await app.exited;
  if (roundError !== null) throw roundError;
}

try {
  await mkdir(localAppData);
  const launcherPath = releaseTier
    ? await installWindowsRelease({
        tier: releaseTier,
        packageDir,
        smokeRoot,
        environment,
      })
    : await buildApp();
  if (releaseTier) {
    // Setup auto-launches with the install profile. Keep the probe's first
    // identity creation isolated, then reuse that fresh profile for reopen.
    environment.LOCALAPPDATA = join(smokeRoot, "probe-local");
    await mkdir(environment.LOCALAPPDATA);
  }
  await runRound("first", launcherPath);
  const firstSnapshot = (await Bun.file(firstState).json()) as {
    readonly databaseName?: string;
  };
  if (!firstSnapshot.databaseName) {
    throw new Error("First-launch snapshot omitted databaseName.");
  }
  const expectedDbFile = `${createHash("sha256").update(firstSnapshot.databaseName, "utf8").digest("hex")}.sqlite3`;
  const nativeDbs = Array.from(
    new Bun.Glob(`**/native-engine/${expectedDbFile}`).scanSync({
      cwd: environment.LOCALAPPDATA,
      absolute: true,
    }),
  );
  if (
    nativeDbs.length === 0 ||
    nativeDbs.every((file) => Bun.file(file).size === 0)
  ) {
    throw new Error(
      `Expected populated native Rust engine database ${expectedDbFile} under ${environment.LOCALAPPDATA}.`,
    );
  }
  await runRound("reopen", launcherPath);
  console.log("Electrobun Windows CEF persistence smoke test passed.");
} catch (error) {
  // Preserve the primary failure in CI even if Windows still holds a profile
  // file open during cleanup.
  console.error(error);
  throw error;
} finally {
  await rm(smokeRoot, { recursive: true, force: true, maxRetries: 5 });
}
