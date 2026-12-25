import { expect, test } from "bun:test";
import { resolve } from "node:path";

const packageRoot = resolve(import.meta.dir, "../..");
const read = (path: string) => Bun.file(resolve(packageRoot, path)).text();

test("the iOS app declares background audio mode, compiles, registers, and tests BackgroundAudioPlugin", async () => {
  const [infoPlist, project, bridgeController, plugin, nativeCheck] =
    await Promise.all([
      read("ios/App/App/Info.plist"),
      read("ios/App/App.xcodeproj/project.pbxproj"),
      read("ios/App/App/BridgeViewController.swift"),
      read("ios/App/App/BackgroundAudioPlugin.swift"),
      read("../../scripts/checks/testNativePurchaseBridge.sh"),
    ]);

  expect(infoPlist).toMatch(
    /<key>UIBackgroundModes<\/key>\s*<array>[\s\S]*<string>audio<\/string>[\s\S]*<\/array>/,
  );
  for (const source of [
    "BackgroundAudioPlugin.swift",
    "BackgroundAudioState.swift",
  ]) {
    expect(project).toMatch(
      new RegExp(
        `Begin PBXSourcesBuildPhase[\\s\\S]*${source.replace(".", "\\.")} in Sources[\\s\\S]*End PBXSourcesBuildPhase`,
      ),
    );
  }
  expect(project).toContain(
    "path = ../BackgroundAudioState/Sources/BackgroundAudioState/BackgroundAudioState.swift;",
  );
  expect(bridgeController).toContain(
    "bridge?.registerPluginInstance(BackgroundAudioPlugin())",
  );
  expect(plugin).toContain('let jsName = "BackgroundAudio"');
  expect(nativeCheck).toContain(
    "swift test --package-path ios/App/BackgroundAudioState",
  );
});

test("the Android app declares Media3 foreground mediaPlayback service and registers BackgroundAudioPlugin", async () => {
  const [manifest, mainActivity, buildGradle, variablesGradle] =
    await Promise.all([
      read("android/app/src/main/AndroidManifest.xml"),
      read("android/app/src/main/java/com/tearleads/app/MainActivity.java"),
      read("android/app/build.gradle"),
      read("android/variables.gradle"),
    ]);

  expect(manifest).toContain(
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
  );
  expect(manifest).toContain(
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />',
  );
  expect(manifest).toMatch(
    /<service[\s\S]*android:name="\.BackgroundAudioService"[\s\S]*android:exported="false"[\s\S]*android:foregroundServiceType="mediaPlayback"[\s\S]*androidx\.media3\.session\.MediaSessionService[\s\S]*<\/service>/,
  );
  expect(mainActivity).toContain(
    "registerPlugin(BackgroundAudioPlugin.class);",
  );
  expect(buildGradle).toContain("androidx.media3:media3-exoplayer:");
  expect(buildGradle).toContain("androidx.media3:media3-session:");
  expect(variablesGradle).toMatch(/androidxMedia3Version\s*=\s*'[0-9.]+'/);
});
