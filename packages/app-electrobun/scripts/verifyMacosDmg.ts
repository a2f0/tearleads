import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { RETIRED_WEBVIEW_FALLBACK_ASSETS } from "./retiredFallbackAssets";

function verifyNames(app: string, mount: string) {
  const expectedName = basename(app, ".app");
  const plistName = execFileSync(
    "/usr/bin/plutil",
    [
      "-extract",
      "CFBundleName",
      "raw",
      "-o",
      "-",
      join(app, "Contents/Info.plist"),
    ],
    { encoding: "utf8" },
  ).trim();
  assert.equal(plistName, expectedName);
  const diskInfo = execFileSync("/usr/sbin/diskutil", [
    "info",
    "-plist",
    mount,
  ]);
  const volumeName = execFileSync(
    "/usr/bin/plutil",
    ["-extract", "VolumeName", "raw", "-o", "-", "-"],
    { input: diskInfo, encoding: "utf8" },
  ).trim();
  assert.equal(volumeName, expectedName);
}

export async function verifyMacosDmg(
  root: string,
  dmg: string,
  archivedApp: string,
  env: Record<string, string | undefined>,
) {
  const mount = join(root, "mounted-dmg");
  const home = join(root, "launch-home");
  await mkdir(mount);
  await mkdir(home);
  execFileSync(
    "/usr/bin/hdiutil",
    ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  try {
    const app = join(mount, basename(archivedApp));
    verifyNames(app, mount);
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    assert.equal(readlinkSync(join(mount, "Applications")), "/Applications");
    assert.equal(
      existsSync(join(app, "Contents/Resources/metadata.json")),
      false,
    );
    // macOS DMGs always bundle and require the native Rust library; retired
    // WebView worker/WASM fallback assets must never ship.
    for (const file of [
      "Info.plist",
      "MacOS/launcher",
      "Resources/version.json",
      "Resources/app/bun/index.js",
      "Resources/app/pkg/native/libtearleads_native.dylib",
      "Resources/app/views/mainview/index.html",
    ])
      assert.deepEqual(
        readFileSync(join(app, "Contents", file)),
        readFileSync(join(archivedApp, "Contents", file)),
        `DMG must contain the expanded app: ${file}`,
      );
    for (const retiredAsset of RETIRED_WEBVIEW_FALLBACK_ASSETS) {
      assert.equal(
        existsSync(
          join(app, "Contents/Resources/app/views/mainview", retiredAsset),
        ),
        false,
        `Retired WebView fallback asset must not enter the DMG: ${retiredAsset}`,
      );
    }
    assert.deepEqual(
      [...new Bun.Glob("**/*.map").scanSync({ cwd: app })],
      [],
      "Source maps must not enter the DMG",
    );

    // Reach the bundled Bun through the native launcher on a read-only volume.
    // Exit in a test-only preload before opening windows, binding the app port,
    // or contacting services; all installer records go into the isolated home.
    // Electrobun's launcher inherits its environment into Bun; its
    // extractor honors ELECTROBUN_INSTALLER_UI_AUTOCLOSE for failure probes.
    const marker = join(root, "dmg-launched");
    const preload = join(root, "launchProbe.ts");
    const dmgNativeLib = join(
      app,
      "Contents/Resources/app/pkg/native/libtearleads_native.dylib",
    );
    await Bun.write(
      preload,
      `import { dlopen, FFIType } from "bun:ffi";
import { writeFileSync } from "node:fs";
const lib = dlopen(${JSON.stringify(dmgNativeLib)}, {
  tearleads_native_abi_version: { args: [], returns: FFIType.u32 },
});
const abi = lib.symbols.tearleads_native_abi_version();
lib.close();
writeFileSync(${JSON.stringify(marker)}, "launched:abi=" + String(abi));
process.exit(0);
`,
    );
    execFileSync(join(app, "Contents/MacOS/launcher"), [], {
      env: {
        ...env,
        HOME: home,
        BUN_OPTIONS: `--preload=${preload}`,
        ELECTROBUN_INSTALLER_UI_AUTOCLOSE: "1",
      },
      timeout: 15_000,
      stdio: "pipe",
    });
    assert.match(readFileSync(marker, "utf8"), /^launched:abi=[1-9]\d*$/u);
    console.log(
      "The expanded DMG app launches and loads libtearleads_native.dylib from a read-only volume.",
    );
  } finally {
    execFileSync("/usr/bin/hdiutil", ["detach", "-force", mount], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  }
}
