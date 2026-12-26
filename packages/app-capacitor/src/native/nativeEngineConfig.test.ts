import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const packageRoot = resolve(import.meta.dir, "../..");
const read = (path: string) => Bun.file(resolve(packageRoot, path)).text();

function extractDlsymSymbols(source: string): string[] {
  return [...source.matchAll(/dlsym\([^,]+,\s*"(tearleads_native_[^"]+)"\)/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);
}

test("iOS registers, compiles, and tests TearleadsEngine and BackgroundSync plugins", async () => {
  const [
    project,
    bridgeController,
    appDelegate,
    infoPlist,
    plugin,
    bgPlugin,
    nativeCheck,
  ] = await Promise.all([
    read("ios/App/App.xcodeproj/project.pbxproj"),
    read("ios/App/App/BridgeViewController.swift"),
    read("ios/App/App/AppDelegate.swift"),
    read("ios/App/App/Info.plist"),
    read("ios/App/App/TearleadsEnginePlugin.swift"),
    read("ios/App/App/BackgroundSyncPlugin.swift"),
    read("../../scripts/checks/testNativePurchaseBridge.sh"),
  ]);

  for (const source of [
    "TearleadsEnginePlugin.swift",
    "TearleadsEngineProtoWire.swift",
    "TearleadsNativeEngineBackend.swift",
    "TearleadsNativeEngineManager.swift",
    "TearleadsNativeKeystore.swift",
    "TearleadsNativeManifestStore.swift",
    "TearleadsPrivateFileIO.swift",
    "BackgroundSyncState.swift",
    "BackgroundSyncStore.swift",
    "BackgroundSyncHeadlessRunner.swift",
    "BackgroundSyncCoordinator.swift",
    "BackgroundSyncPlugin.swift",
  ]) {
    expect(project).toMatch(
      new RegExp(
        `Begin PBXSourcesBuildPhase[\\s\\S]*${source.replace(".", "\\.")} in Sources[\\s\\S]*End PBXSourcesBuildPhase`,
      ),
    );
  }
  expect(project).not.toContain("TearleadsNativeBlobStore.swift");
  expect(project).not.toContain("TearleadsNativeSqliteManager.swift");
  for (const spmFile of [
    "TearleadsEngineProtoWire.swift",
    "TearleadsNativeEngineBackend.swift",
    "TearleadsNativeEngineManager.swift",
    "TearleadsNativeKeystore.swift",
    "TearleadsNativeManifestStore.swift",
    "TearleadsPrivateFileIO.swift",
    "BackgroundSyncState.swift",
    "BackgroundSyncStore.swift",
    "BackgroundSyncHeadlessRunner.swift",
  ]) {
    expect(project).toContain(
      `path = ../TearleadsEngineState/Sources/TearleadsEngineState/${spmFile};`,
    );
  }
  expect(bridgeController).toContain(
    "bridge?.registerPluginInstance(TearleadsEnginePlugin())",
  );
  expect(bridgeController).toContain(
    "bridge?.registerPluginInstance(BackgroundSyncPlugin())",
  );
  expect(appDelegate).toContain(
    "BackgroundSyncCoordinator.shared.registerBackgroundTasks()",
  );
  expect(infoPlist).toMatch(
    /<key>UIBackgroundModes<\/key>\s*<array>[\s\S]*<string>audio<\/string>[\s\S]*<string>fetch<\/string>[\s\S]*<string>processing<\/string>[\s\S]*<\/array>/,
  );
  expect(infoPlist).toMatch(
    /<key>BGTaskSchedulerPermittedIdentifiers<\/key>\s*<array>[\s\S]*\$\(PRODUCT_BUNDLE_IDENTIFIER\)\.bg-sync\.refresh[\s\S]*\$\(PRODUCT_BUNDLE_IDENTIFIER\)\.bg-sync\.processing[\s\S]*<\/array>/,
  );
  expect(plugin).toContain('let jsName = "TearleadsEngine"');
  expect(bgPlugin).toContain('let jsName = "BackgroundSync"');
  expect(nativeCheck).toContain(
    "swift test --package-path ios/App/TearleadsEngineState",
  );
});

test("iOS Xcode project wires conditional XCFramework linking without dead-stripping symbols", async () => {
  const [project, script, engineSwift, rubyLib] = await Promise.all([
    read("ios/App/App.xcodeproj/project.pbxproj"),
    read("ios/App/scripts/prepareNativeLdflags.sh"),
    read(
      "ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineBackend.swift",
    ),
    read("fastlane/lib/native_rust_bundle.rb"),
  ]);

  expect(project).toContain("Prepare TearleadsNative Linker Flags");
  expect(project).toContain("scripts/prepareNativeLdflags.sh");
  expect(
    project.match(/-Wl,@\$\(DERIVED_FILE_DIR\)\/tearleads-native\.ldflags/g)
      ?.length,
  ).toBe(3);
  expect(project.match(/STRIP_STYLE = "non-global";/g)?.length).toBe(3);

  const swiftSymbols = [...new Set(extractDlsymSymbols(engineSwift))].sort();
  const ldflagsSymbols = [
    ...script.matchAll(/^_(tearleads_native_[a-z0-9_]+)$/gm),
  ]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined)
    .sort();
  const rubySymbolsBlock = rubyLib.match(
    /IOS_NATIVE_REQUIRED_SYMBOLS = %w\[([\s\S]*?)\]\.freeze/,
  )?.[1];
  const rubySymbols = (rubySymbolsBlock ?? "").trim().split(/\s+/).sort();

  expect(swiftSymbols.length).toBe(10);
  expect(ldflagsSymbols).toEqual(swiftSymbols);
  expect(rubySymbols).toEqual(swiftSymbols);
});

test("prepareNativeLdflags.sh handles optional, required, and spaced XCFramework paths", async () => {
  const scriptPath = resolve(
    packageRoot,
    "ios/App/scripts/prepareNativeLdflags.sh",
  );
  const workDir = await mkdtemp(join(tmpdir(), "tearleads-ios-ldflags-"));
  const derivedDir = join(workDir, "derived");
  const xcfDir = join(workDir, "path with spaces/TearleadsNative.xcframework");
  const outFile = join(derivedDir, "tearleads-native.ldflags");

  try {
    const { PATH = "" } = process.env;
    const runScript = (env: Record<string, string>) =>
      Bun.spawnSync(["sh", scriptPath], {
        env: {
          PATH,
          DERIVED_FILE_DIR: derivedDir,
          PLATFORM_NAME: "iphoneos",
          TEARLEADS_NATIVE_XCFRAMEWORK: xcfDir,
          ...env,
        },
        stderr: "pipe",
      });

    const optionalMissing = runScript({
      TEARLEADS_REQUIRE_NATIVE_XCFRAMEWORK: "0",
    });
    expect(optionalMissing.exitCode, optionalMissing.stderr.toString()).toBe(0);
    expect(await Bun.file(outFile).text()).toBe("");

    const requiredMissing = runScript({
      TEARLEADS_REQUIRE_NATIVE_XCFRAMEWORK: "1",
    });
    expect(requiredMissing.exitCode).toBe(1);
    expect(requiredMissing.stderr.toString()).toContain(
      "Missing TearleadsNative.xcframework slice",
    );

    await mkdir(join(xcfDir, "ios-arm64"), { recursive: true });
    await mkdir(join(xcfDir, "ios-arm64-simulator"), { recursive: true });
    await Bun.write(join(xcfDir, "ios-arm64/libtearleads_native.a"), "arm64");
    await Bun.write(
      join(xcfDir, "ios-arm64-simulator/libtearleads_native.a"),
      "",
    );

    const deviceOk = runScript({
      PLATFORM_NAME: "iphoneos",
      TEARLEADS_REQUIRE_NATIVE_XCFRAMEWORK: "1",
    });
    expect(deviceOk.exitCode, deviceOk.stderr.toString()).toBe(0);
    const deviceFlags = await Bun.file(outFile).text();
    expect(deviceFlags).toContain("-force_load");
    expect(deviceFlags).toContain(
      `"${join(xcfDir, "ios-arm64/libtearleads_native.a")}"`,
    );
    expect(deviceFlags).toContain("_tearleads_native_abi_version");

    const emptySim = runScript({ PLATFORM_NAME: "iphonesimulator" });
    expect(emptySim.exitCode).toBe(1);
    expect(emptySim.stderr.toString()).toContain("slice is empty");

    await Bun.write(
      join(xcfDir, "ios-arm64-simulator/libtearleads_native.a"),
      "sim",
    );
    const simOk = runScript({ PLATFORM_NAME: "iphonesimulator" });
    expect(simOk.exitCode, simOk.stderr.toString()).toBe(0);
    expect(await Bun.file(outFile).text()).toContain(
      `"${join(xcfDir, "ios-arm64-simulator/libtearleads_native.a")}"`,
    );

    const simX86Optional = runScript({
      PLATFORM_NAME: "iphonesimulator",
      ARCHS: "arm64 x86_64",
    });
    expect(simX86Optional.exitCode, simX86Optional.stderr.toString()).toBe(0);
    expect(await Bun.file(outFile).text()).toBe("");

    const simX86Required = runScript({
      PLATFORM_NAME: "iphonesimulator",
      ARCHS: "arm64 x86_64",
      TEARLEADS_REQUIRE_NATIVE_XCFRAMEWORK: "1",
    });
    expect(simX86Required.exitCode).toBe(1);
    expect(simX86Required.stderr.toString()).toContain("arm64 simulator");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Android registers TearleadsEngine and BackgroundSync, wires WorkManager and JNI v7, and keeps JNI bridges in R8", async () => {
  const [
    mainActivity,
    plugin,
    bgPlugin,
    bgCoordinator,
    bgWorker,
    bridgeKt,
    jniC,
    variablesGradle,
    buildGradle,
    proguardRules,
  ] = await Promise.all([
    read("android/app/src/main/java/com/tearleads/app/MainActivity.java"),
    read(
      "android/app/src/main/java/com/tearleads/app/TearleadsEnginePlugin.kt",
    ),
    read("android/app/src/main/java/com/tearleads/app/BackgroundSyncPlugin.kt"),
    read(
      "android/app/src/main/java/com/tearleads/app/BackgroundSyncCoordinator.kt",
    ),
    read("android/app/src/main/java/com/tearleads/app/BackgroundSyncWorker.kt"),
    read(
      "android/app/src/main/java/com/tearleads/app/TearleadsNativeEngineBridge.kt",
    ),
    read("../core/mobile/android/tearleads_jni.c"),
    read("android/variables.gradle"),
    read("android/app/build.gradle"),
    read("android/app/proguard-rules.pro"),
  ]);

  expect(mainActivity).toContain(
    "registerPlugin(TearleadsEnginePlugin.class);",
  );
  expect(mainActivity).toContain("registerPlugin(BackgroundSyncPlugin.class);");
  expect(plugin).toContain('@CapacitorPlugin(name = "TearleadsEngine")');
  expect(bgPlugin).toContain('@CapacitorPlugin(name = "BackgroundSync")');
  expect(bgCoordinator).toContain("ExistingPeriodicWorkPolicy.KEEP");
  expect(bgWorker).toContain("CoroutineWorker");
  expect(variablesGradle).toContain("androidxWorkVersion =");
  expect(buildGradle).toMatch(
    /implementation "androidx\.work:work-runtime-ktx:\$\{rootProject\.ext\.androidxWorkVersion\}"/,
  );
  expect(buildGradle).toContain("abiFilters 'arm64-v8a', 'x86_64'");
  expect(buildGradle).toContain(
    "jniLibs.srcDir '../../../core/pkg/mobile/android/jniLibs'",
  );
  expect(proguardRules).not.toContain("TearleadsNativeSqliteBridge");
  expect(proguardRules).toContain(
    "-keep,includedescriptorclasses class com.tearleads.app.TearleadsNativeEngineBridge",
  );
  expect(proguardRules).toContain("static <methods>;");
  expect(proguardRules).toContain("native <methods>;");

  const ktExternals = [
    ...bridgeKt.matchAll(/external fun (native[A-Za-z0-9_]+)\(/g),
  ]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined)
    .sort();
  const cExports = [
    ...jniC.matchAll(
      /Java_com_tearleads_app_TearleadsNativeEngineBridge_(native[A-Za-z0-9_]+)\(/g,
    ),
  ]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined)
    .sort();

  expect(ktExternals.length).toBe(9);
  expect(cExports).toEqual(ktExternals);
});

test("legacy community SQLite and biometric Capacitor plugins are removed", async () => {
  const [packageJson, capConfig] = await Promise.all([
    read("package.json"),
    read("capacitor.config.ts"),
  ]);

  expect(packageJson).not.toContain("@capacitor-community/sqlite");
  expect(packageJson).not.toContain("@capgo/capacitor-native-biometric");
  expect(capConfig).not.toContain("CapacitorSQLite");
});
