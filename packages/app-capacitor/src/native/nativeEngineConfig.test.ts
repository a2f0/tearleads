import { expect, test } from "bun:test";
import { resolve } from "node:path";

const packageRoot = resolve(import.meta.dir, "../..");
const read = (path: string) => Bun.file(resolve(packageRoot, path)).text();

test("iOS registers, compiles, and tests the TearleadsEngine plugin", async () => {
  const [project, bridgeController, plugin, nativeCheck] = await Promise.all([
    read("ios/App/App.xcodeproj/project.pbxproj"),
    read("ios/App/App/BridgeViewController.swift"),
    read("ios/App/App/TearleadsEnginePlugin.swift"),
    read("../../scripts/checks/testNativePurchaseBridge.sh"),
  ]);

  for (const source of [
    "TearleadsEnginePlugin.swift",
    "TearleadsNativeBlobStore.swift",
    "TearleadsNativeEngineBackend.swift",
    "TearleadsNativeEngineManager.swift",
    "TearleadsNativeSqliteManager.swift",
  ]) {
    expect(project).toMatch(
      new RegExp(
        `Begin PBXSourcesBuildPhase[\\s\\S]*${source.replace(".", "\\.")} in Sources[\\s\\S]*End PBXSourcesBuildPhase`,
      ),
    );
  }
  expect(project).toContain(
    "path = ../TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeBlobStore.swift;",
  );
  expect(project).toContain(
    "path = ../TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineBackend.swift;",
  );
  expect(project).toContain(
    "path = ../TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineManager.swift;",
  );
  expect(project).toContain(
    "path = ../TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeSqliteManager.swift;",
  );
  expect(bridgeController).toContain(
    "bridge?.registerPluginInstance(TearleadsEnginePlugin())",
  );
  expect(plugin).toContain('let jsName = "TearleadsEngine"');
  expect(nativeCheck).toContain(
    "swift test --package-path ios/App/TearleadsEngineState",
  );
});

test("Android registers the TearleadsEngine plugin", async () => {
  const [mainActivity, plugin] = await Promise.all([
    read("android/app/src/main/java/com/tearleads/app/MainActivity.java"),
    read(
      "android/app/src/main/java/com/tearleads/app/TearleadsEnginePlugin.kt",
    ),
  ]);

  expect(mainActivity).toContain(
    "registerPlugin(TearleadsEnginePlugin.class);",
  );
  expect(plugin).toContain('@CapacitorPlugin(name = "TearleadsEngine")');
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
