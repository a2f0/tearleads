import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { requireRubyBundle } from "./support/requireRubyBundle";

const packageRoot = resolve(import.meta.dir, "../..");
const scratch = await mkdtemp(join(tmpdir(), "tearleads-native-rust-bundle-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const releaseEnvFilter =
  /^(ANDROID|APP_STORE|APPLE|GOOGLE_PLAY|IOS|MATCH|SKIP|SUPPLY|TESTFLIGHT|VITE)_/;
const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !releaseEnvFilter.test(name)),
);

async function runBundleRuby(body: string, env: Record<string, string> = {}) {
  await requireRubyBundle();
  const script = [
    'require "json"',
    'require "zip"',
    'require "fastlane"',
    "Fastlane.load_actions",
    'fastfile = Fastlane::FastFile.new("fastlane/Fastfile")',
    body,
  ].join("\n");
  const child = Bun.spawn(["bundle", "exec", "ruby", "-e", script], {
    cwd: packageRoot,
    env: {
      ...baseEnv,
      FASTLANE_OPT_OUT_USAGE: "1",
      FASTLANE_SKIP_UPDATE_CHECK: "1",
      NATIVE_RELEASE_SECRETS_DIR: scratch,
      NATIVE_RELEASE_TIER: "staging",
      ...env,
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode, stderr).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
}

describe("NativeRustBundle iOS verification", () => {
  test("verifies TearleadsNative.xcframework slices and fails closed when incomplete", async () => {
    const validXcf = join(scratch, "valid/TearleadsNative.xcframework");
    await mkdir(join(validXcf, "ios-arm64"), { recursive: true });
    await mkdir(join(validXcf, "ios-arm64-simulator"), { recursive: true });
    await Bun.write(join(validXcf, "Info.plist"), "<plist/>");
    await Bun.write(join(validXcf, "ios-arm64/libtearleads_native.a"), "arm64");
    await Bun.write(
      join(validXcf, "ios-arm64-simulator/libtearleads_native.a"),
      "sim",
    );

    const emptySliceXcf = join(scratch, "empty/TearleadsNative.xcframework");
    await mkdir(join(emptySliceXcf, "ios-arm64"), { recursive: true });
    await mkdir(join(emptySliceXcf, "ios-arm64-simulator"), {
      recursive: true,
    });
    await Bun.write(join(emptySliceXcf, "Info.plist"), "<plist/>");
    await Bun.write(join(emptySliceXcf, "ios-arm64/libtearleads_native.a"), "");
    await Bun.write(
      join(emptySliceXcf, "ios-arm64-simulator/libtearleads_native.a"),
      "sim",
    );

    const noPlistXcf = join(scratch, "no-plist/TearleadsNative.xcframework");
    await mkdir(join(noPlistXcf, "ios-arm64"), { recursive: true });

    const result = await runBundleRuby(`
attempt = lambda do |&block|
  block.call
  "ok"
rescue NativeRustBundle::VerificationError => e
  "error: #{e.message}"
end
puts JSON.generate(
  valid: attempt.call { NativeRustBundle.verify_ios_xcframework!(${JSON.stringify(validXcf)}) },
  missing: attempt.call { NativeRustBundle.verify_ios_xcframework!(${JSON.stringify(join(scratch, "absent.xcframework"))}) },
  noPlist: attempt.call { NativeRustBundle.verify_ios_xcframework!(${JSON.stringify(noPlistXcf)}) },
  emptySlice: attempt.call { NativeRustBundle.verify_ios_xcframework!(${JSON.stringify(emptySliceXcf)}) }
)
`);
    expect(result.valid).toBe("ok");
    expect(result.missing).toContain(
      "TearleadsNative.xcframework was not built",
    );
    expect(result.noPlist).toContain("missing Info.plist");
    expect(result.emptySlice).toContain("missing required static libraries");
    expect(result.emptySlice).toContain("ios-arm64/libtearleads_native.a");
  });

  test("parses dyld_info exports and validates IPA bundles fail-closed", async () => {
    const result = await runBundleRuby(`
scratch = ${JSON.stringify(scratch)}
def write_ipa(path, entries)
  Zip::File.open(path, create: true) do |zip|
    entries.each { |name, content| zip.get_output_stream(name) { |io| io.write(content) } }
  end
end

plist = CFPropertyList::List.new
plist.value = CFPropertyList.guess({ "CFBundleExecutable" => "TearleadsApp" })
binary_plist = plist.to_str(CFPropertyList::List::FORMAT_BINARY)

valid_ipa = File.join(scratch, "valid.ipa")
write_ipa(valid_ipa, {
  "Payload/App.app/Info.plist" => binary_plist,
  "Payload/App.app/TearleadsApp" => "macho-bytes"
})

missing_exe_ipa = File.join(scratch, "missing-exe.ipa")
write_ipa(missing_exe_ipa, { "Payload/App.app/Info.plist" => binary_plist })

two_apps_ipa = File.join(scratch, "two-apps.ipa")
write_ipa(two_apps_ipa, {
  "Payload/App.app/App" => "x",
  "Payload/Other.app/Other" => "x"
})

sample_dyld = <<~OUT
  /tmp/App [arm64]:
      -exports:
          offset      symbol
          0x00000000  __mh_execute_header
          0x00004000  _tearleads_native_abi_version
          0x00004008  _tearleads_native_free
  /tmp/App [arm64e]:
      -exports:
          offset      symbol
          0x00004000  _tearleads_native_abi_version
OUT
parsed = NativeRustBundle::Ios.parse_dyld_info_exports(sample_dyld)
all_symbols = IOS_NATIVE_REQUIRED_SYMBOLS.to_set

attempt = lambda do |&block|
  block.call
  "ok"
rescue NativeRustBundle::VerificationError => e
  "error: #{e.message}"
end

puts JSON.generate(
  parsedArm64: parsed["arm64"].to_a.sort,
  parsedArm64e: parsed["arm64e"].to_a.sort,
  valid: attempt.call { NativeRustBundle.verify_ios_ipa!(valid_ipa, symbol_reader: ->(_p) { { "arm64" => all_symbols } }) },
  missingAbi: attempt.call {
    partial = all_symbols - ["tearleads_native_abi_version"]
    NativeRustBundle.verify_ios_ipa!(valid_ipa, symbol_reader: ->(_p) { { "arm64" => partial } })
  },
  missingOneArch: attempt.call {
    partial = all_symbols - ["tearleads_native_engine_call"]
    NativeRustBundle.verify_ios_ipa!(valid_ipa, symbol_reader: ->(_p) { { "arm64" => all_symbols, "arm64e" => partial } })
  },
  missingExe: attempt.call { NativeRustBundle.verify_ios_ipa!(missing_exe_ipa, symbol_reader: ->(_p) { { "arm64" => all_symbols } }) },
  twoApps: attempt.call { NativeRustBundle.verify_ios_ipa!(two_apps_ipa, symbol_reader: ->(_p) { { "arm64" => all_symbols } }) }
)
`);
    expect(result.parsedArm64).toEqual([
      "_mh_execute_header",
      "tearleads_native_abi_version",
      "tearleads_native_free",
    ]);
    expect(result.parsedArm64e).toEqual(["tearleads_native_abi_version"]);
    expect(result.valid).toBe("ok");
    expect(result.missingAbi).toContain(
      "[arm64] is missing linked Tearleads native symbols: tearleads_native_abi_version",
    );
    expect(result.missingOneArch).toContain(
      "[arm64e] is missing linked Tearleads native symbols: tearleads_native_engine_call",
    );
    expect(result.missingExe).toContain(
      "missing app executable Payload/App.app/TearleadsApp",
    );
    expect(result.twoApps).toContain("exactly one Payload/*.app bundle");
  });

  if (process.platform === "darwin") {
    test("verifies a real Mach-O binary via xcrun dyld_info and rejects plain-stripped binaries", async () => {
      const workDir = join(scratch, "real-macho");
      await mkdir(workDir, { recursive: true });
      const libC = join(workDir, "lib.c");
      const mainC = join(workDir, "main.c");
      await Bun.write(
        libC,
        [
          "#include <stdint.h>",
          "uint32_t tearleads_native_abi_version(void) { return 4u; }",
          "void tearleads_native_free(uint64_t a, uint64_t b) { (void)a; (void)b; }",
          "int32_t tearleads_native_sqlite_open_memory(void) { return 0; }",
          "int32_t tearleads_native_sqlite_open_persistent(void) { return 0; }",
          "int32_t tearleads_native_sqlite_exec(void) { return 0; }",
          "int32_t tearleads_native_sqlite_close(void) { return 0; }",
          "int32_t tearleads_native_engine_open_memory(void) { return 0; }",
          "int32_t tearleads_native_engine_open_persistent(void) { return 0; }",
          "int32_t tearleads_native_engine_call(void) { return 0; }",
          "int32_t tearleads_native_engine_close(void) { return 0; }",
        ].join("\n"),
      );
      await Bun.write(mainC, "int main(void) { return 0; }\n");

      const buildScript = [
        "set -eu",
        `xcrun clang -O2 -c "${libC}" -o "${workDir}/lib.o"`,
        `ar rcs "${workDir}/libtearleads_native.a" "${workDir}/lib.o"`,
        `xcrun clang -O2 "${mainC}" -Wl,-dead_strip -Wl,-force_load,"${workDir}/libtearleads_native.a" \\`,
        "  -Wl,-u,_tearleads_native_abi_version -Wl,-u,_tearleads_native_free \\",
        "  -Wl,-u,_tearleads_native_sqlite_open_memory -Wl,-u,_tearleads_native_sqlite_open_persistent \\",
        "  -Wl,-u,_tearleads_native_sqlite_exec -Wl,-u,_tearleads_native_sqlite_close \\",
        "  -Wl,-u,_tearleads_native_engine_open_memory -Wl,-u,_tearleads_native_engine_open_persistent \\",
        `  -Wl,-u,_tearleads_native_engine_call -Wl,-u,_tearleads_native_engine_close -o "${workDir}/App"`,
        `cp "${workDir}/App" "${workDir}/AppStrippedAll"`,
        `strip -x "${workDir}/App"`,
        `strip "${workDir}/AppStrippedAll"`,
      ].join("\n");
      const compile = Bun.spawnSync(["sh", "-c", buildScript], {
        stderr: "pipe",
      });
      expect(compile.exitCode, compile.stderr.toString()).toBe(0);

      const result = await runBundleRuby(`
work_dir = ${JSON.stringify(workDir)}
def make_ipa(ipa_path, bin_path)
  Zip::File.open(ipa_path, create: true) do |zip|
    zip.get_output_stream("Payload/App.app/App") { |io| io.write(File.binread(bin_path)) }
  end
end
good_ipa = File.join(work_dir, "good.ipa")
stripped_ipa = File.join(work_dir, "stripped.ipa")
make_ipa(good_ipa, File.join(work_dir, "App"))
make_ipa(stripped_ipa, File.join(work_dir, "AppStrippedAll"))

good = begin
  NativeRustBundle.verify_ios_ipa!(good_ipa)
  "ok"
rescue NativeRustBundle::VerificationError => e
  "error: #{e.message}"
end
stripped = begin
  NativeRustBundle.verify_ios_ipa!(stripped_ipa)
  "ok"
rescue NativeRustBundle::VerificationError => e
  "error: #{e.message}"
end
puts JSON.generate(good: good, stripped: stripped)
`);
      expect(result.good).toBe("ok");
      expect(result.stripped).toContain("tearleads_native_abi_version");
      expect(result.stripped).toContain("tearleads_native_engine_call");
    });
  }
});

describe("NativeRustBundle Android verification", () => {
  test("resolves ANDROID_NDK_HOME from explicit env or newest SDK NDK install", async () => {
    const fakeSdk = join(scratch, "android-sdk");
    await mkdir(join(fakeSdk, "ndk/9.0.1/toolchains/llvm/prebuilt"), {
      recursive: true,
    });
    await mkdir(join(fakeSdk, "ndk/27.1.12297006/toolchains/llvm/prebuilt"), {
      recursive: true,
    });
    await mkdir(join(fakeSdk, "ndk/28.0.0-broken"), { recursive: true });

    const result = await runBundleRuby(`
sdk = ${JSON.stringify(fakeSdk)}
puts JSON.generate(
  explicitHome: NativeRustBundle.resolve_android_ndk_home({ "ANDROID_NDK_HOME" => "/opt/ndk-a", "ANDROID_HOME" => sdk }),
  explicitRoot: NativeRustBundle.resolve_android_ndk_home({ "ANDROID_NDK_ROOT" => "/opt/ndk-b", "ANDROID_HOME" => sdk }),
  discovered: NativeRustBundle.resolve_android_ndk_home({ "ANDROID_HOME" => sdk }),
  absent: NativeRustBundle.resolve_android_ndk_home({})
)
`);
    expect(result).toEqual({
      explicitHome: "/opt/ndk-a",
      explicitRoot: "/opt/ndk-b",
      discovered: join(fakeSdk, "ndk/27.1.12297006"),
      absent: null,
    });
  });

  test("verifies prebuilt jniLibs and packaged AAB/APK archives fail-closed", async () => {
    const validJni = join(scratch, "jni-valid");
    for (const abi of ["arm64-v8a", "x86_64"]) {
      await mkdir(join(validJni, abi), { recursive: true });
      await Bun.write(join(validJni, abi, "libtearleads_native.so"), "elf");
      await Bun.write(join(validJni, abi, "libtearleads_native_jni.so"), "jni");
    }
    const incompleteJni = join(scratch, "jni-incomplete");
    await mkdir(join(incompleteJni, "arm64-v8a"), { recursive: true });
    await Bun.write(
      join(incompleteJni, "arm64-v8a/libtearleads_native.so"),
      "elf",
    );

    const result = await runBundleRuby(`
scratch = ${JSON.stringify(scratch)}
def write_zip(path, entries)
  Zip::File.open(path, create: true) do |zip|
    entries.each { |name, content| zip.get_output_stream(name) { |io| io.write(content) } }
  end
end

valid_aab = File.join(scratch, "app-release.aab")
write_zip(valid_aab, {
  "base/lib/arm64-v8a/libtearleads_native.so" => "a",
  "base/lib/arm64-v8a/libtearleads_native_jni.so" => "b",
  "base/lib/x86_64/libtearleads_native.so" => "c",
  "base/lib/x86_64/libtearleads_native_jni.so" => "d"
})

valid_apk = File.join(scratch, "app-release.apk")
write_zip(valid_apk, {
  "lib/arm64-v8a/libtearleads_native.so" => "a",
  "lib/arm64-v8a/libtearleads_native_jni.so" => "b",
  "lib/x86_64/libtearleads_native.so" => "c",
  "lib/x86_64/libtearleads_native_jni.so" => "d"
})

missing_jni_aab = File.join(scratch, "missing-jni.aab")
write_zip(missing_jni_aab, {
  "base/lib/arm64-v8a/libtearleads_native.so" => "a",
  "base/lib/x86_64/libtearleads_native.so" => "c",
  "base/lib/x86_64/libtearleads_native_jni.so" => "d"
})

stray_abi_aab = File.join(scratch, "stray-abi.aab")
write_zip(stray_abi_aab, {
  "base/lib/arm64-v8a/libtearleads_native.so" => "a",
  "base/lib/arm64-v8a/libtearleads_native_jni.so" => "b",
  "base/lib/x86_64/libtearleads_native.so" => "c",
  "base/lib/x86_64/libtearleads_native_jni.so" => "d",
  "base/lib/armeabi-v7a/libthirdparty.so" => "e"
})

attempt = lambda do |&block|
  block.call
  "ok"
rescue NativeRustBundle::VerificationError => e
  "error: #{e.message}"
end

puts JSON.generate(
  validJni: attempt.call { NativeRustBundle.verify_android_jni_libs!(${JSON.stringify(validJni)}) },
  incompleteJni: attempt.call { NativeRustBundle.verify_android_jni_libs!(${JSON.stringify(incompleteJni)}) },
  validAab: attempt.call { NativeRustBundle.verify_android_archive!(valid_aab) },
  validApk: attempt.call { NativeRustBundle.verify_android_archive!(valid_apk) },
  missingJniAab: attempt.call { NativeRustBundle.verify_android_archive!(missing_jni_aab) },
  strayAbiAab: attempt.call { NativeRustBundle.verify_android_archive!(stray_abi_aab) }
)
`);
    expect(result.validJni).toBe("ok");
    expect(result.incompleteJni).toContain("libtearleads_native_jni.so");
    expect(result.validAab).toBe("ok");
    expect(result.validApk).toBe("ok");
    expect(result.missingJniAab).toContain(
      "base/lib/arm64-v8a/libtearleads_native_jni.so",
    );
    expect(result.strayAbiAab).toContain(
      "base/lib/armeabi-v7a/libtearleads_native.so",
    );
  });
});

describe("Fastlane release lane native Rust wiring", () => {
  test("iOS build_release invokes build:mobile:ios, requires XCFramework, and verifies the IPA", async () => {
    const result = await runBundleRuby(`
events = []
ipa_out = File.join(${JSON.stringify(scratch)}, "lane.ipa")
File.write(ipa_out, "stub-ipa")
fastfile.define_singleton_method(:load_ios_release_secrets_env) { events << "secrets" }
fastfile.define_singleton_method(:ensure_revenuecat_store_key!) { |*| events << "revenuecat" }
fastfile.define_singleton_method(:next_ios_release_build_number) { |_o| { build_number: 42, merged_pr_number: 42, testflight_latest_build_number: nil, version: "1.0" } }
fastfile.define_singleton_method(:require_ios_team_id!) { |_o| "TEAM123" }
fastfile.define_singleton_method(:sh) { |cmd| events << "sh:#{cmd}" }
NativeRustBundle.define_singleton_method(:verify_ios_xcframework!) { events << "verify_xcframework" }
fastfile.define_singleton_method(:ensure_release_ios_capacitor_sync!) { events << "sync_check" }
fastfile.define_singleton_method(:generate_ios_image_assets!) { events << "images" }
SwiftPackagePins.define_singleton_method(:verify_around) { |_p, &b| events << "pins"; b.call }
fastfile.define_singleton_method(:with_ios_signing_keychain) { |&b| events << "keychain"; b.call }
fastfile.define_singleton_method(:install_ios_appstore_signing_assets!) { "match AppStore com.tearleads.staging.app" }
fastfile.define_singleton_method(:configure_ios_manual_signing!) { |*| events << "signing" }
captured_xcargs = nil
fastfile.define_singleton_method(:build_app) do |opts|
  captured_xcargs = opts[:xcargs]
  events << "build_app"
  ipa_out
end
fastfile.define_singleton_method(:require_ios_testflight_assets!) { |p| [p] }
NativeRustBundle.define_singleton_method(:verify_ios_ipa!) { |p| events << "verify_ipa:#{p == ipa_out}" }
fastfile.define_singleton_method(:print_ios_testflight_assets) { |_| }

fastfile.runner.execute(:build_release, :ios, {})
puts JSON.generate(events: events, xcargs: Shellwords.split(captured_xcargs))
`);
    expect(result.events).toEqual([
      "secrets",
      "revenuecat",
      expect.stringContaining("build:mobile:ios"),
      "verify_xcframework",
      "sh:bun run build:release ios",
      "sh:bun run cap:sync:staging ios",
      "sync_check",
      "images",
      "pins",
      "keychain",
      "signing",
      "build_app",
      "verify_ipa:true",
    ]);
    expect(result.xcargs).toContain("TEARLEADS_REQUIRE_NATIVE_XCFRAMEWORK=1");
  });

  test("Android build_release and build_release_apk build jniLibs and verify packaged archives", async () => {
    const fakeSdk = join(scratch, "lane-sdk");
    const expectedNdk = join(fakeSdk, "ndk/27.1.12297006");
    await mkdir(join(expectedNdk, "toolchains/llvm/prebuilt"), {
      recursive: true,
    });
    const result = await runBundleRuby(
      `
events = []
fastfile.define_singleton_method(:load_android_release_secrets_env) { events << "secrets" }
fastfile.define_singleton_method(:ensure_revenuecat_store_key!) { |*| events << "revenuecat" }
fastfile.define_singleton_method(:next_android_release_build_number) { |_o| { build_number: 42, google_play_latest_build_number: nil, merged_pr_number: 42 } }
fastfile.define_singleton_method(:require_android_release_signing!) { events << "signing" }
fastfile.define_singleton_method(:sh) { |cmd| events << "sh:#{cmd}" }
NativeRustBundle.define_singleton_method(:verify_android_jni_libs!) { events << "verify_jni_libs" }
fastfile.define_singleton_method(:ensure_release_capacitor_sync!) { events << "sync_check" }
fastfile.define_singleton_method(:run_android_gradle) { |*args| events << "gradle:#{args.join(' ')}" }
fastfile.define_singleton_method(:require_android_play_release_assets!) { [Fastlane::FastFile.const_get(:RELEASE_AAB_PATH)] }
NativeRustBundle.define_singleton_method(:verify_android_archive!) { |p| events << "verify_archive:#{File.basename(p)}" }
fastfile.define_singleton_method(:print_android_play_release_assets) { |_| }

fastfile.runner.execute(:build_release, :android, {})
release_events = events.dup
events.clear
fastfile.runner.execute(:build_release_apk, :android, {})
puts JSON.generate(releaseEvents: release_events, apkEvents: events)
`,
      { ANDROID_HOME: fakeSdk },
    );
    expect(result.releaseEvents).toEqual([
      "secrets",
      "revenuecat",
      "signing",
      expect.stringContaining(`ANDROID_NDK_HOME=${expectedNdk} bun run --cwd`),
      "verify_jni_libs",
      "sh:bun run build:release android",
      "sh:bun run cap:sync:staging android",
      "sync_check",
      "gradle:bundleStaging -PtearleadsVersionCode=42",
      "verify_archive:app-staging.aab",
    ]);
    expect(result.releaseEvents[3]).toContain("build:mobile:android");
    expect(result.apkEvents).toEqual([
      expect.stringContaining("build:mobile:android"),
      "verify_jni_libs",
      "sh:VITE_SENTRY_DSN= bun run build",
      "sh:bun run cap:sync:staging android",
      "sync_check",
      "gradle:assembleStaging",
      "verify_archive:app-staging.apk",
    ]);
  });
});
