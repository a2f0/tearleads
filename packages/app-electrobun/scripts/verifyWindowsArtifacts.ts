import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  windowsArtifactDigest,
  windowsReleaseNames,
} from "./windowsReleaseArtifacts";

// Windows' bsdtar understands both the installer ZIP and the update tar.
const tar =
  process.platform === "win32" ? "C:/Windows/System32/tar.exe" : "tar";
function listArchive(path: string) {
  const unzip = process.platform === "linux" && path.endsWith(".zip");
  return execFileSync(
    unzip ? "unzip" : tar,
    unzip ? ["-Z1", path] : ["-tf", path],
    {
      encoding: "utf8",
    },
  ).split(/\r?\n/);
}

const MIN_NATIVE_LIBRARY_BYTES = 1_000_000;

async function verifyWindowsNativeLibrary(
  resources: string,
  verifyNativeLoad: boolean,
): Promise<void> {
  const nativeLib = join(resources, "app/pkg/native/tearleads_native.dll");
  const file = Bun.file(nativeLib);
  assert.ok(
    await file.exists(),
    "Missing native Windows library tearleads_native.dll",
  );
  assert.ok(
    file.size > MIN_NATIVE_LIBRARY_BYTES,
    "Native Windows library tearleads_native.dll is truncated",
  );
  const dosBuffer = await file.slice(0, 64).arrayBuffer();
  const dosBytes = new Uint8Array(dosBuffer);
  assert.deepEqual(
    Array.from(dosBytes.slice(0, 2)),
    [0x4d, 0x5a],
    "Native Windows library must have a DOS MZ header",
  );
  const peOffset = new DataView(dosBuffer).getUint32(0x3c, true);
  assert.ok(
    peOffset >= 0x40 && peOffset + 24 <= file.size,
    "Native Windows library has an invalid PE header offset",
  );
  const peBuffer = await file.slice(peOffset, peOffset + 24).arrayBuffer();
  const peBytes = new Uint8Array(peBuffer);
  assert.deepEqual(
    Array.from(peBytes.slice(0, 4)),
    [0x50, 0x45, 0x00, 0x00],
    "Native Windows library must have a PE signature",
  );
  const peView = new DataView(peBuffer);
  assert.equal(
    peView.getUint16(4, true),
    0x8664,
    "Native Windows library must target AMD64 (x64)",
  );
  assert.ok(
    (peView.getUint16(22, true) & 0x2000) !== 0,
    "Native Windows library must have IMAGE_FILE_DLL characteristic",
  );
  if (verifyNativeLoad) {
    // Load the DLL in a short-lived child process so Windows releases its file
    // handle before the caller cleans up the extracted temp directory.
    const abi = execFileSync(
      process.execPath,
      [
        "-e",
        'import { dlopen, FFIType } from "bun:ffi"; const lib = dlopen(process.env.TEARLEADS_VERIFY_NATIVE_LIB!, { tearleads_native_abi_version: { args: [], returns: FFIType.u32 } }); const v = lib.symbols.tearleads_native_abi_version(); lib.close(); console.log(String(v));',
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEARLEADS_VERIFY_NATIVE_LIB: nativeLib },
      },
    ).trim();
    assert.match(abi, /^[1-9]\d*$/u, "Unexpected tearleads_native ABI");
  }
}

async function verifyRendererAssets(resources: string, tier: string) {
  const view = join(resources, "app/views/mainview");
  assert.ok(await Bun.file(join(view, "index.html")).exists());
  assert.ok(await Bun.file(join(view, "engine-worker.js")).exists());
  assert.ok(await Bun.file(join(view, "worker.js")).exists());
  assert.ok(Bun.file(join(view, "sqlite3.wasm")).size > 1_000_000);
  assert.ok(
    Bun.file(join(view, "tearleads_engine_wasm.wasm")).size > 1_000_000,
  );
  const metadata = await Bun.file(join(resources, "build.json")).json();
  assert.equal(metadata.defaultRenderer, "cef");
  assert.ok(metadata.availableRenderers.includes("cef"));
  const chunks = (await readdir(view)).filter((name) => name.endsWith(".js"));
  const scripts = (
    await Promise.all(chunks.map((name) => Bun.file(join(view, name)).text()))
  ).join("\n");
  assert.ok(
    scripts.includes(
      tier === "staging"
        ? "https://api-staging.tearleads.com"
        : "https://api.tearleads.com",
    ),
  );
}

async function writeReleaseManifest(
  artifacts: string,
  tier: string,
  commit: string,
) {
  const names = windowsReleaseNames(tier);
  const files = [names.installer, names.update, names.archive];
  const sha256 = Object.fromEntries(
    await Promise.all(
      files.map(async (name) => [
        name,
        await windowsArtifactDigest(join(artifacts, name)),
      ]),
    ),
  );
  await Bun.write(
    join(artifacts, `${names.installer}.sha256`),
    `${sha256[names.installer]}  ${names.installer}\n`,
  );
  await Bun.write(
    join(artifacts, "release.json"),
    JSON.stringify({ tier, commit, target: "win-x64", sha256 }, null, 2),
  );
}

async function verifyUpdateHash(
  packageRoot: string,
  artifacts: string,
  tier: string,
  updateTar: string,
  installerHash: unknown,
) {
  const names = windowsReleaseNames(tier);
  const updaterPath = join(
    packageRoot,
    ".hutch/devkit/api/sdks/main/core/Updater.ts",
  );
  const updater = await import(updaterPath);
  const manifest = updater.validateUpdateManifest(
    await Bun.file(join(artifacts, names.update)).json(),
    {
      identifier: "com.tearleads.app",
      channel: names.channel,
      platform: "win",
      arch: "x64",
    },
  );
  const updateHash = execFileSync(
    process.execPath,
    [
      join(import.meta.dirname, "readWindowsUpdateHash.ts"),
      updaterPath,
      updateTar,
    ],
    { encoding: "utf8" },
  ).trim();
  assert.equal(updateHash, manifest.hash);
  assert.equal(installerHash, manifest.hash);
}

export async function verifyWindowsArtifacts(
  tier: string,
  packageRoot: string,
  commit: string,
  options?: { readonly verifyNativeLoad?: boolean | undefined },
): Promise<void> {
  const names = windowsReleaseNames(tier);
  assert.match(commit ?? "", /^[a-f0-9]{40}$/);
  const artifacts = join(packageRoot, "build/artifacts");
  const temp = await mkdtemp(join(tmpdir(), "windows-artifacts-"));
  try {
    const installerContents = listArchive(join(artifacts, names.installer));
    assert.ok(
      installerContents.some((name) => name.endsWith(".exe")),
      "Missing setup executable",
    );
    assert.ok(
      installerContents.some((name) => name.endsWith(".tar.zst")),
      "Missing installer payload",
    );
    const installerRoot = join(temp, "installer");
    await mkdir(installerRoot);
    if (process.platform === "linux") {
      execFileSync("unzip", [
        "-q",
        join(artifacts, names.installer),
        "-d",
        installerRoot,
      ]);
    } else
      execFileSync(tar, [
        "-xf",
        join(artifacts, names.installer),
        "-C",
        installerRoot,
      ]);
    const setupStem =
      tier === "staging" ? "Tearleads-Setup-canary" : "Tearleads-Setup";
    assert.ok(await Bun.file(join(installerRoot, `${setupStem}.exe`)).exists());
    assert.equal(
      await windowsArtifactDigest(
        join(installerRoot, ".installer", `${setupStem}.tar.zst`),
      ),
      await windowsArtifactDigest(join(artifacts, names.archive)),
      "Installer payload must match the updater archive",
    );
    const installerMetadata = await Bun.file(
      join(installerRoot, ".installer", `${setupStem}.metadata.json`),
    ).json();
    const updateTar = join(temp, "update.tar");
    await Bun.write(
      updateTar,
      Bun.zstdDecompressSync(
        await Bun.file(join(artifacts, names.archive)).arrayBuffer(),
      ),
    );
    const paths = listArchive(updateTar);
    assert.ok(
      ![...paths, ...installerContents, ...(await readdir(artifacts))].some(
        (name) => name.endsWith(".map"),
      ),
      "Source maps must not ship",
    );
    await verifyUpdateHash(
      packageRoot,
      artifacts,
      tier,
      updateTar,
      installerMetadata.hash,
    );
    execFileSync(tar, ["-xf", updateTar, "-C", temp]);
    const resources = join(temp, names.appName, "Resources");
    await verifyWindowsNativeLibrary(
      resources,
      options?.verifyNativeLoad ?? false,
    );
    await verifyRendererAssets(resources, tier);
    await writeReleaseManifest(artifacts, tier, commit);
    console.log(
      `Verified Windows ${tier} installer, updater hash, CEF, native Rust library, renderer, and SQLite assets.`,
    );
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) {
  const { BUILD_GIT_SHA: commit } = process.env;
  await verifyWindowsArtifacts(
    process.argv[2] ?? "",
    resolve(import.meta.dirname, ".."),
    commit ?? "",
    {
      verifyNativeLoad: process.platform === "win32" && process.arch === "x64",
    },
  );
}
