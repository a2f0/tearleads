import { afterAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runBundleRubyJson } from "./support/runBundleRuby";

const androidDir = resolve(import.meta.dir, "../../android");
const libDir = resolve(import.meta.dir, "../lib");
const scratch = await mkdtemp(join(tmpdir(), "android-native-libraries-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

// The body runs with the release libraries loaded, an `elf` helper that builds
// a 64-bit shared library whose one loadable segment has the given alignment,
// `write_zip`, and `attempt`, which returns "ok" or the error's message.
function runRuby(body: string, args: string[] = []) {
  const script = [
    'require "json"',
    `require ${JSON.stringify(join(libDir, "android_ndk.rb"))}`,
    `require ${JSON.stringify(join(libDir, "native_rust_bundle.rb"))}`,
    `
def elf(alignment)
  header = "\\x7FELF\\x02\\x01".b.ljust(0x40, "\\0")
  header[0x20, 8] = [0x40].pack("Q<")
  header[0x36, 4] = [0x38, 1].pack("S<S<")
  header + [1].pack("L<").ljust(0x30, "\\0") + [alignment].pack("Q<")
end

def write_zip(path, entries)
  Zip::File.open(path, create: true) do |zip|
    entries.each { |name, content| zip.get_output_stream(name) { |io| io.write(content) } }
  end
  path
end

def attempt
  yield
  "ok"
rescue StandardError => e
  e.message
end
`,
    body,
  ].join("\n");
  return runBundleRubyJson(script, { args });
}

test("Gradle and the release lane build with the NDK pinned in variables.gradle", async () => {
  const pinned = await runRuby(
    "puts JSON.generate(AndroidNdk.pinned_version(ARGV.fetch(0)))",
    [join(androidDir, "variables.gradle")],
  );
  const appBuild = await readFile(join(androidDir, "app/build.gradle"), "utf8");

  expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
  expect(appBuild).toContain("ndkVersion = rootProject.ext.ndkVersion");
});

test("the SDK comes from local.properties, then ANDROID_HOME, then ANDROID_SDK_ROOT", async () => {
  const properties = join(scratch, "local.properties");
  await Bun.write(properties, "# local\nsdk.dir=/sdk/local\n");

  const roots = await runRuby(
    `
properties, absent = ARGV
puts JSON.generate([
  AndroidNdk.sdk_root({ "ANDROID_HOME" => "/sdk/home" }, properties),
  AndroidNdk.sdk_root({ "ANDROID_HOME" => "/sdk/home", "ANDROID_SDK_ROOT" => "/sdk/root" }, absent),
  AndroidNdk.sdk_root({ "ANDROID_HOME" => " ", "ANDROID_SDK_ROOT" => "/sdk/root" }, absent),
  attempt { AndroidNdk.sdk_root({}, absent) }
])
`,
    [properties, join(scratch, "absent.properties")],
  );

  expect(roots).toEqual([
    "/sdk/local",
    "/sdk/home",
    "/sdk/root",
    `No Android SDK: set ANDROID_HOME or sdk.dir in ${join(scratch, "absent.properties")}.`,
  ]);
});

async function fakeSdk(name: string, sdkmanager?: string) {
  const root = join(scratch, name);
  await mkdir(root, { recursive: true });
  if (sdkmanager !== undefined) {
    const path = join(root, "cmdline-tools/latest/bin/sdkmanager");
    await Bun.write(path, sdkmanager);
    await chmod(path, 0o755);
  }
  return root;
}

// Prints the NDK directory, or the error's message.
const ensureScript = `
home = begin
  AndroidNdk.ensure_installed!(ARGV.fetch(0), "28.2.13676358")
rescue AndroidNdk::Error => e
  e.message
end
puts JSON.generate(home)
`;

test("a missing pinned NDK is installed with the SDK's sdkmanager", async () => {
  const sdk = await fakeSdk(
    "installs",
    `#!/bin/sh
[ "$1" = --install ] || exit 2
mkdir -p "$(dirname "$0")/../../../ndk/\${2#ndk;}/toolchains/llvm/prebuilt"
`,
  );

  expect(await runRuby(ensureScript, [sdk])).toBe(
    join(sdk, "ndk/28.2.13676358"),
  );
});

test("an installed NDK is used without sdkmanager", async () => {
  const sdk = await fakeSdk("installed");
  await mkdir(join(sdk, "ndk/28.2.13676358/toolchains/llvm/prebuilt"), {
    recursive: true,
  });

  expect(await runRuby(ensureScript, [sdk])).toBe(
    join(sdk, "ndk/28.2.13676358"),
  );
});

test("an NDK sdkmanager cannot install stops the release with the fix", async () => {
  const noTool = await fakeSdk("no-sdkmanager");
  const refused = await fakeSdk(
    "refused",
    "#!/bin/sh\necho 'License not accepted'\nexit 1\n",
  );

  expect(await runRuby(ensureScript, [noTool])).toBe(
    `Android NDK 28.2.13676358 is missing and ${join(noTool, "cmdline-tools/latest/bin/sdkmanager")} is not installed to fetch it.`,
  );
  const message = await runRuby(ensureScript, [refused]);
  expect(message).toStartWith(
    "sdkmanager could not install ndk;28.2.13676358. Accept the SDK licenses",
  );
  expect(message).toContain("License not accepted");
});

test("packaged libraries must be 16 KB aligned, only the ones the app loads, and symbolized", async () => {
  const results = await runRuby(
    `
scratch = ARGV.fetch(0)
ours = %w[arm64-v8a x86_64].flat_map do |abi|
  %w[libtearleads_native.so libtearleads_native_jni.so].map { |lib| ["base/lib/#{abi}/#{lib}", elf(0x4000)] }
end.to_h
symbols = ours.keys.to_h do |name|
  abi, lib = name.split("/").last(2)
  ["BUNDLE-METADATA/com.android.tools.build.debugsymbols/#{abi}/#{lib}.dbg", "dbg"]
end
bundle = ours.merge(symbols)
verify = ->(name, entries) { attempt { NativeRustBundle.verify_android_archive!(write_zip(File.join(scratch, name), entries)) } }
puts JSON.generate(
  valid: verify.call("valid.aab", bundle.merge("base/lib/arm64-v8a/libcamera.so" => elf(0x10000))),
  validApk: verify.call("valid.apk", ours.transform_keys { |name| name.delete_prefix("base/") }),
  pageSize: verify.call("page.aab", bundle.merge("base/lib/x86_64/libtearleads_native_jni.so" => elf(0x1000))),
  notElf: verify.call("text.aab", bundle.merge("base/lib/arm64-v8a/libcamera.so" => "text")),
  unused: verify.call("unused.aab", bundle.merge("base/lib/arm64-v8a/libtearleads_engine_wasm.so" => elf(0x4000))),
  unstripped: verify.call("unstripped.aab", ours),
  missing: verify.call("missing.aab", bundle.except("base/lib/arm64-v8a/libtearleads_native_jni.so")),
  strayAbi: verify.call("stray.aab", bundle.merge("base/lib/armeabi-v7a/libthirdparty.so" => "e"))
)
`,
    [scratch],
  );

  expect(results.valid).toBe("ok");
  expect(results.validApk).toBe("ok");
  expect(results.pageSize).toEndWith(
    "packages libraries not aligned to 16 KB pages: base/lib/x86_64/libtearleads_native_jni.so (4096)",
  );
  expect(results.notElf).toEndWith(
    "base/lib/arm64-v8a/libcamera.so (not a 64-bit little-endian ELF file)",
  );
  expect(results.unused).toEndWith(
    "packages unexpected Tearleads libraries: base/lib/arm64-v8a/libtearleads_engine_wasm.so",
  );
  expect(results.unstripped).toEndWith(
    "lacks native debug symbols: " +
      ["arm64-v8a", "x86_64"]
        .flatMap((abi) =>
          ["libtearleads_native.so", "libtearleads_native_jni.so"].map(
            (lib) =>
              `BUNDLE-METADATA/com.android.tools.build.debugsymbols/${abi}/${lib}.dbg`,
          ),
        )
        .join(", "),
  );
  expect(results.missing).toContain(
    "missing bundled Tearleads native libraries: base/lib/arm64-v8a/libtearleads_native_jni.so",
  );
  expect(results.strayAbi).toContain(
    "base/lib/armeabi-v7a/libtearleads_native.so",
  );
});

test("prebuilt jniLibs need both libraries for every ABI", async () => {
  const valid = join(scratch, "jni-valid");
  for (const abi of ["arm64-v8a", "x86_64"]) {
    await mkdir(join(valid, abi), { recursive: true });
    await Bun.write(join(valid, abi, "libtearleads_native.so"), "elf");
    await Bun.write(join(valid, abi, "libtearleads_native_jni.so"), "jni");
  }
  const incomplete = join(scratch, "jni-incomplete");
  await mkdir(join(incomplete, "arm64-v8a"), { recursive: true });
  await Bun.write(join(incomplete, "arm64-v8a/libtearleads_native.so"), "elf");

  const results = await runRuby(
    "puts JSON.generate(ARGV.map { |dir| attempt { NativeRustBundle.verify_android_jni_libs!(dir) } })",
    [valid, incomplete],
  );

  expect(results[0]).toBe("ok");
  expect(results[1]).toContain(
    join(incomplete, "arm64-v8a/libtearleads_native_jni.so"),
  );
});
