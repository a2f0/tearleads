import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Updater = {
  validateUpdateManifest(
    value: unknown,
    expected: {
      identifier: string;
      channel: string;
      platform: string;
      arch: string;
    },
  ): { hash: string };
  readUpdateHashFromTar(path: string): Promise<string>;
};

// Source maps are uploaded from staging outside the app; none may ship.
function assertNoSourceMaps(paths: readonly string[], where: string) {
  const maps = paths.filter((path) => path.endsWith(".map"));
  assert.deepEqual(maps, [], `Source maps must not ship in ${where}`);
}

const MIN_NATIVE_LIBRARY_BYTES = 1_000_000;

async function verifyLinuxNativeLibrary(
  resources: string,
  verifyNativeLoad: boolean,
): Promise<void> {
  const nativeLib = join(resources, "app/pkg/native/libtearleads_native.so");
  await access(nativeLib);
  assert.ok(
    Bun.file(nativeLib).size > MIN_NATIVE_LIBRARY_BYTES,
    "Native Linux library libtearleads_native.so is missing or truncated",
  );
  const headerBuffer = await Bun.file(nativeLib).slice(0, 64).arrayBuffer();
  const header = new Uint8Array(headerBuffer);
  assert.ok(
    header.byteLength >= 20,
    "Native Linux library header is too short",
  );
  const view = new DataView(headerBuffer);
  assert.deepEqual(
    Array.from(header.slice(0, 4)),
    [0x7f, 0x45, 0x4c, 0x46],
    "Native Linux library must have an ELF header",
  );
  assert.equal(header[4], 2, "Native Linux library must be ELF64");
  assert.equal(header[5], 1, "Native Linux library must be little-endian");
  assert.equal(
    view.getUint16(16, true),
    3,
    "Native Linux library must be an ELF shared object (ET_DYN)",
  );
  assert.equal(
    view.getUint16(18, true),
    0x3e,
    "Native Linux library must target x86_64",
  );
  if (verifyNativeLoad) {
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
    assert.match(abi, /^[1-9]\d*$/u, "Unexpected libtearleads_native ABI");
  }
}

export async function verifyLinuxArtifacts(
  tier: "staging" | "production",
  packageRoot: string,
  options?: { readonly verifyNativeLoad?: boolean | undefined },
): Promise<void> {
  const channel = tier === "staging" ? "canary" : "stable";
  const app = tier === "staging" ? "Tearleads-canary" : "Tearleads";
  const prefix = `${channel}-linux-x64`;
  const artifacts = join(packageRoot, "build/artifacts");
  const installerPrefix = tier === "staging" ? "canary-linux-x64" : "linux-x64";
  const temporary = await mkdtemp(join(tmpdir(), "tearleads-linux-artifacts-"));
  try {
    const installer = join(artifacts, `${installerPrefix}-${app}-Setup.tar.gz`);
    const contents = execFileSync("tar", ["-tzf", installer], {
      encoding: "utf8",
    });
    assert.match(contents, /(?:^|\/)installer\n/);
    assertNoSourceMaps(await readdir(artifacts), "the artifact directory");
    assertNoSourceMaps(contents.split("\n"), "the installer");
    const tar = join(temporary, "update.tar");
    execFileSync(
      "zstd",
      ["-d", join(artifacts, `${prefix}-${app}.tar.zst`), "-o", tar],
      { stdio: "ignore" },
    );
    const updater = (await import(
      join(packageRoot, ".hutch/devkit/api/sdks/main/core/Updater.ts")
    )) as Updater;
    assert.equal(typeof updater.validateUpdateManifest, "function");
    assert.equal(typeof updater.readUpdateHashFromTar, "function");
    const manifest = updater.validateUpdateManifest(
      await Bun.file(join(artifacts, `${prefix}-update.json`)).json(),
      {
        identifier: "com.tearleads.app",
        channel,
        platform: "linux",
        arch: "x64",
      },
    );
    assert.equal(await updater.readUpdateHashFromTar(tar), manifest.hash);
    assertNoSourceMaps(
      execFileSync("tar", ["-tf", tar], { encoding: "utf8" }).split("\n"),
      "the update archive",
    );
    execFileSync("tar", ["-xf", tar, "-C", temporary]);
    const resources = join(temporary, app, "Resources");
    await verifyLinuxNativeLibrary(
      resources,
      options?.verifyNativeLoad ?? false,
    );
    const view = join(resources, "app/views/mainview");
    await access(join(view, "index.html"));
    await access(join(view, "engine-worker.js"));
    await access(join(view, "worker.js"));
    assert.ok(Bun.file(join(view, "sqlite3.wasm")).size > 1_000_000);
    assert.ok(
      Bun.file(join(view, "tearleads_engine_wasm.wasm")).size > 1_000_000,
    );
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
    console.log(
      `Verified Linux ${tier} installer, updater hash, native Rust library, renderer, and SQLite assets.`,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const tier = process.argv[2];
  if (
    process.platform !== "linux" ||
    (tier !== "staging" && tier !== "production")
  )
    throw new Error(
      "Usage on Linux: bun verifyLinuxArtifacts.ts <staging|production>",
    );
  await verifyLinuxArtifacts(tier, resolve(import.meta.dirname, ".."), {
    verifyNativeLoad: process.arch === "x64",
  });
}
