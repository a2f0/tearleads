import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "buildMobileNative.sh");

const ANDROID_TRIPLES = ["aarch64-linux-android", "x86_64-linux-android"];

// Each stub logs its call; cargo also logs the compilers cc-rs would use, and
// `cargo ndk` leaves each Android library where cargo would, beside the unused
// one its cdylib dependency produces.
const STUBS = {
  uname: "#!/bin/sh\necho Darwin\n",
  xcrun: `#!/bin/sh
printf 'xcrun %s\\n' "$*" >> "$STUB_LOG"
[ -z "\${STUB_XCRUN_FAIL:-}" ] || exit 1
printf '/xcode/%s/clang\\n' "$2"
`,
  cargo: `#!/bin/sh
printf 'cargo %s device=%s simulator=%s ios=%s\\n' "$*" "\${CC_aarch64_apple_ios:-}" "\${CC_aarch64_apple_ios_sim:-}" "\${IPHONEOS_DEPLOYMENT_TARGET:-}" >> "$STUB_LOG"
[ "$1" = ndk ] || exit 0
for triple in ${ANDROID_TRIPLES.join(" ")}; do
  mkdir -p "$CARGO_TARGET_DIR/$triple/release-native/deps"
  echo native > "$CARGO_TARGET_DIR/$triple/release-native/libtearleads_native.so"
  echo unused > "$CARGO_TARGET_DIR/$triple/release-native/deps/libtearleads_engine_wasm.so"
done
`,
  "cargo-ndk": "#!/bin/sh\nexit 0\n",
  xcodebuild: "#!/bin/sh\nprintf 'xcodebuild\\n' >> \"$STUB_LOG\"\n",
};

// Each NDK clang logs the link and writes its output, the argument after -o.
const NDK_CLANG = `#!/bin/sh
printf 'clang %s\\n' "$*" >> "$STUB_LOG"
while [ "$1" != -o ]; do shift; done
echo jni > "$2"
`;

function writeExecutable(path: string, body: string) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Runs a build on a PATH of stubs plus the few tools it needs. */
function build(target: "ios" | "android", env: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mobile-native-")));
  temporary.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const tool of ["cp", "dirname", "mkdir", "rm"]) {
    const path = Bun.which(tool);
    if (!path) throw new Error(`${tool} is not on PATH`);
    symlinkSync(path, join(bin, tool));
  }
  for (const [tool, body] of Object.entries(STUBS)) {
    writeExecutable(join(bin, tool), body);
  }
  const ndk = join(root, "ndk");
  const ndkBin = join(ndk, "toolchains/llvm/prebuilt/darwin-x86_64/bin");
  mkdirSync(ndkBin, { recursive: true });
  for (const triple of ANDROID_TRIPLES) {
    writeExecutable(join(ndkBin, `${triple}31-clang`), NDK_CLANG);
  }
  const out = join(root, "out");
  // A library an earlier build left in the output.
  mkdirSync(join(out, "arm64-v8a"), { recursive: true });
  writeFileSync(join(out, "arm64-v8a/libtearleads_engine_wasm.so"), "stale");
  const bash = Bun.which("bash");
  if (!bash) throw new Error("bash is not on PATH");
  const log = join(root, "stub.log");
  const result = Bun.spawnSync({
    cmd: [bash, script, target, out],
    env: {
      PATH: bin,
      ANDROID_NDK_HOME: ndk,
      CARGO_TARGET_DIR: join(root, "target"),
      STUB_LOG: log,
      ...env,
    },
  });
  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
    out,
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
  const result = build("ios");

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls).toEqual([
    "xcrun --sdk iphoneos --find clang",
    "xcrun --sdk iphonesimulator --find clang",
    ...cargoCalls("18.0"),
    "xcodebuild",
  ]);
});

test("a caller's deployment target replaces the default", () => {
  const result = build("ios", { IPHONEOS_DEPLOYMENT_TARGET: "17.2" });

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.filter((call) => call.startsWith("cargo "))).toEqual(
    cargoCalls("17.2"),
  );
});

test("a missing Xcode clang stops the build before cargo runs", () => {
  const result = build("ios", { STUB_XCRUN_FAIL: "1" });

  expect(result.exitCode).not.toBe(0);
  expect(result.calls).toEqual(["xcrun --sdk iphoneos --find clang"]);
});

test("Android packages only the libraries the app loads, aligned to 16 KB pages", () => {
  const result = build("android");

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls[0]).toStartWith(
    "cargo ndk -t arm64-v8a -t x86_64 build --locked --profile release-native -p tearleads-native ",
  );
  const links = result.calls.filter((call) => call.startsWith("clang "));
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link).toContain(" -Wl,-z,max-page-size=16384 ");
  }
  for (const abi of ["arm64-v8a", "x86_64"]) {
    expect(readdirSync(join(result.out, abi)).sort()).toEqual([
      "libtearleads_native.so",
      "libtearleads_native_jni.so",
    ]);
  }
});

test("TEARLEADS_CORE_OSS=1 forwards --no-default-features to iOS and Android builds", () => {
  const ios = build("ios", { TEARLEADS_CORE_OSS: "1" });
  expect(ios.exitCode, ios.stderr).toBe(0);
  const iosCargo = ios.calls.filter((call) => call.startsWith("cargo "));
  expect(iosCargo).toHaveLength(2);
  for (const call of iosCargo) {
    expect(call).toContain(" -p tearleads-native --no-default-features ");
  }

  const android = build("android", { TEARLEADS_CORE_OSS: "1" });
  expect(android.exitCode, android.stderr).toBe(0);
  expect(android.calls[0]).toStartWith(
    "cargo ndk -t arm64-v8a -t x86_64 build --locked --profile release-native -p tearleads-native --no-default-features ",
  );
});
