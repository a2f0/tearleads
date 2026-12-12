import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "buildMobileNative.sh");

// Each stub logs its call; cargo also logs the compilers cc-rs would use.
const STUBS = {
  uname: "#!/bin/sh\necho Darwin\n",
  xcrun: `#!/bin/sh
printf 'xcrun %s\\n' "$*" >> "$STUB_LOG"
[ -z "\${STUB_XCRUN_FAIL:-}" ] || exit 1
printf '/xcode/%s/clang\\n' "$2"
`,
  cargo: `#!/bin/sh
printf 'cargo %s device=%s simulator=%s ios=%s\\n' "$*" "\${CC_aarch64_apple_ios:-}" "\${CC_aarch64_apple_ios_sim:-}" "\${IPHONEOS_DEPLOYMENT_TARGET:-}" >> "$STUB_LOG"
`,
  xcodebuild: "#!/bin/sh\nprintf 'xcodebuild\\n' >> \"$STUB_LOG\"\n",
};

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Runs the iOS build on a PATH of stubs plus the few tools it needs. */
function buildIos(env: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mobile-native-")));
  temporary.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const tool of ["dirname", "mkdir", "rm"]) {
    const path = Bun.which(tool);
    if (!path) throw new Error(`${tool} is not on PATH`);
    symlinkSync(path, join(bin, tool));
  }
  for (const [tool, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, tool), body);
    chmodSync(join(bin, tool), 0o755);
  }
  const bash = Bun.which("bash");
  if (!bash) throw new Error("bash is not on PATH");
  const log = join(root, "stub.log");
  const result = Bun.spawnSync({
    cmd: [bash, script, "ios", join(root, "out")],
    env: {
      PATH: bin,
      CARGO_TARGET_DIR: join(root, "target"),
      STUB_LOG: log,
      ...env,
    },
  });
  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
  };
}

const COMPILERS =
  "device=/xcode/iphoneos/clang simulator=/xcode/iphonesimulator/clang";

function cargoCalls(deploymentTarget: string) {
  return ["aarch64-apple-ios", "aarch64-apple-ios-sim"].map(
    (target) =>
      `cargo rustc --locked --profile release-native -p tearleads-native --target ${target} --crate-type staticlib ${COMPILERS} ios=${deploymentTarget}`,
  );
}

test("both iOS targets compile C with Xcode's clang for the App's iOS", () => {
  const result = buildIos();

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls).toEqual([
    "xcrun --sdk iphoneos --find clang",
    "xcrun --sdk iphonesimulator --find clang",
    ...cargoCalls("18.0"),
    "xcodebuild",
  ]);
});

test("a caller's deployment target replaces the default", () => {
  const result = buildIos({ IPHONEOS_DEPLOYMENT_TARGET: "17.2" });

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.filter((call) => call.startsWith("cargo "))).toEqual(
    cargoCalls("17.2"),
  );
});

test("a missing Xcode clang stops the build before cargo runs", () => {
  const result = buildIos({ STUB_XCRUN_FAIL: "1" });

  expect(result.exitCode).not.toBe(0);
  expect(result.calls).toEqual(["xcrun --sdk iphoneos --find clang"]);
});
