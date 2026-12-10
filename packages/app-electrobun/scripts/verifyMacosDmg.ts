import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";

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
    for (const file of [
      "Info.plist",
      "MacOS/launcher",
      "Resources/version.json",
      "Resources/app/bun/index.js",
      "Resources/app/views/mainview/index.html",
      "Resources/app/views/mainview/worker.js",
      "Resources/app/views/mainview/sqlite3.wasm",
      ...(existsSync(
        join(
          archivedApp,
          "Contents/Resources/app/pkg/native/libtearleads_native.dylib",
        ),
      )
        ? ["Resources/app/pkg/native/libtearleads_native.dylib"]
        : []),
    ])
      assert.deepEqual(
        readFileSync(join(app, "Contents", file)),
        readFileSync(join(archivedApp, "Contents", file)),
        `DMG must contain the expanded app: ${file}`,
      );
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
    await Bun.write(
      preload,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "launched"); process.exit(0);\n`,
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
    assert.equal(readFileSync(marker, "utf8"), "launched");
    console.log("The expanded DMG app launches from a read-only volume.");
  } finally {
    execFileSync("/usr/bin/hdiutil", ["detach", "-force", mount], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  }
}
