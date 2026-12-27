import { expect, test } from "bun:test";
import { resolve } from "node:path";

const packageRoot = resolve(import.meta.dir, "..");
const read = (path: string) => Bun.file(resolve(packageRoot, path)).text();
const stripXmlComments = (xml: string) =>
  xml.replaceAll(/<!--[\s\S]*?-->/g, "");

const STORAGE_DOMAINS = [
  "root",
  "file",
  "database",
  "sharedpref",
  "external",
  "device_root",
  "device_file",
  "device_database",
  "device_sharedpref",
] as const;

const APP_FUNCTIONALITY = "NSPrivacyCollectedDataTypePurposeAppFunctionality";

test("iOS bundles PrivacyInfo.xcprivacy with collected data types and Required Reason APIs", async () => {
  const [manifestRaw, project, fileIoSwift] = await Promise.all([
    read("ios/App/App/PrivacyInfo.xcprivacy"),
    read("ios/App/App.xcodeproj/project.pbxproj"),
    read(
      "ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsPrivateFileIO.swift",
    ),
  ]);
  const manifest = stripXmlComments(manifestRaw);

  expect(manifest).toMatch(/<key>NSPrivacyTracking<\/key>\s*<false\/>/);
  expect(manifest).toMatch(/<key>NSPrivacyTrackingDomains<\/key>\s*<array\/>/);

  const collectedBlock = manifest.match(
    /<key>NSPrivacyCollectedDataTypes<\/key>\s*<array>([\s\S]*?)<\/array>\s*<key>NSPrivacyAccessedAPITypes<\/key>/,
  )?.[1];
  expect(collectedBlock).toBeDefined();

  const collectedTypes = [
    ...(collectedBlock ?? "").matchAll(
      /<dict>\s*<key>NSPrivacyCollectedDataType<\/key>\s*<string>([^<]+)<\/string>\s*<key>NSPrivacyCollectedDataTypeLinked<\/key>\s*<(true|false)\/>\s*<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*<(true|false)\/>\s*<key>NSPrivacyCollectedDataTypePurposes<\/key>\s*<array>([\s\S]*?)<\/array>\s*<\/dict>/g,
    ),
  ].map(([, dataType, linked, tracking, purposesBlock = ""]) => ({
    dataType,
    linked: linked === "true",
    tracking: tracking === "true",
    purposes: [...purposesBlock.matchAll(/<string>([^<]+)<\/string>/g)].map(
      (match) => match[1],
    ),
  }));

  expect(collectedTypes).toEqual([
    {
      dataType: "NSPrivacyCollectedDataTypeUserID",
      linked: true,
      tracking: false,
      purposes: [APP_FUNCTIONALITY],
    },
    {
      dataType: "NSPrivacyCollectedDataTypeDeviceID",
      linked: true,
      tracking: false,
      purposes: [APP_FUNCTIONALITY],
    },
    {
      dataType: "NSPrivacyCollectedDataTypePurchaseHistory",
      linked: true,
      tracking: false,
      purposes: [APP_FUNCTIONALITY],
    },
    {
      dataType: "NSPrivacyCollectedDataTypeOtherUserContent",
      linked: true,
      tracking: false,
      purposes: [APP_FUNCTIONALITY],
    },
    {
      dataType: "NSPrivacyCollectedDataTypeCrashData",
      linked: false,
      tracking: false,
      purposes: [APP_FUNCTIONALITY],
    },
    {
      dataType: "NSPrivacyCollectedDataTypeOtherDiagnosticData",
      linked: false,
      tracking: false,
      purposes: [APP_FUNCTIONALITY],
    },
    {
      dataType: "NSPrivacyCollectedDataTypeOtherDataTypes",
      linked: true,
      tracking: false,
      purposes: [APP_FUNCTIONALITY],
    },
  ]);

  // First-party Swift calls Darwin.lstat/fstat on container files (C617.1);
  // statically linked libtearleads_native.a (sqlite3mc) calls fstatfs/statfs (E174.1).
  expect(fileIoSwift).toContain("Darwin.lstat(");
  expect(fileIoSwift).toContain("Darwin.fstat(");

  const apiEntries = [
    ...manifest.matchAll(
      /<dict>\s*<key>NSPrivacyAccessedAPIType<\/key>\s*<string>([^<]+)<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>([\s\S]*?)<\/array>\s*<\/dict>/g,
    ),
  ].map(([, apiType, reasonsBlock = ""]) => ({
    apiType,
    reasons: [...reasonsBlock.matchAll(/<string>([^<]+)<\/string>/g)].map(
      (match) => match[1],
    ),
  }));

  expect(apiEntries).toEqual([
    {
      apiType: "NSPrivacyAccessedAPICategoryFileTimestamp",
      reasons: ["C617.1"],
    },
    {
      apiType: "NSPrivacyAccessedAPICategoryDiskSpace",
      reasons: ["E174.1"],
    },
  ]);

  // Verify exact PBXFileReference -> PBXBuildFile -> PBXResourcesBuildPhase + App PBXGroup wiring.
  const fileRefMatch = project.match(
    /([0-9A-F]{24}) \/\* PrivacyInfo\.xcprivacy \*\/ = \{isa = PBXFileReference; lastKnownFileType = text\.xml; path = PrivacyInfo\.xcprivacy; sourceTree = "<group>"; \};/,
  );
  expect(fileRefMatch?.[1]).toBeDefined();
  const fileRefId = fileRefMatch?.[1] ?? "";

  const buildFileMatch = project.match(
    new RegExp(
      `([0-9A-F]{24}) /\\* PrivacyInfo\\.xcprivacy in Resources \\*/ = \\{isa = PBXBuildFile; fileRef = ${fileRefId} /\\* PrivacyInfo\\.xcprivacy \\*/; \\};`,
    ),
  );
  expect(buildFileMatch?.[1]).toBeDefined();
  const buildFileId = buildFileMatch?.[1] ?? "";

  const resourcesPhase = project.match(
    /Begin PBXResourcesBuildPhase[\s\S]*?End PBXResourcesBuildPhase/,
  )?.[0];
  expect(resourcesPhase).toContain(
    `${buildFileId} /* PrivacyInfo.xcprivacy in Resources */,`,
  );

  const appGroup = project.match(
    /\/\* App \*\/ = \{\s*isa = PBXGroup;\s*children = \(([\s\S]*?)\);/,
  )?.[1];
  expect(appGroup).toContain(`${fileRefId} /* PrivacyInfo.xcprivacy */,`);
});

test("iOS Info.plist requires arm64 for iOS 18+ and omits unused Face ID permission", async () => {
  const [infoPlist, project] = await Promise.all([
    read("ios/App/App/Info.plist"),
    read("ios/App/App.xcodeproj/project.pbxproj"),
  ]);

  const capabilities = infoPlist.match(
    /<key>UIRequiredDeviceCapabilities<\/key>\s*<array>([\s\S]*?)<\/array>/,
  )?.[1];
  expect(capabilities).toContain("<string>arm64</string>");
  expect(capabilities).not.toContain("<string>armv7</string>");

  const deploymentTargets = [
    ...project.matchAll(/IPHONEOS_DEPLOYMENT_TARGET = ([0-9.]+);/g),
  ].map((match) => Number(match[1]));
  expect(deploymentTargets.length).toBeGreaterThanOrEqual(6);
  for (const target of deploymentTargets) {
    expect(target).toBeGreaterThanOrEqual(18);
  }

  expect(infoPlist).not.toContain("NSFaceIDUsageDescription");
});

test("Android excludes all storage domains from cloud backup and device transfer and drops unused USE_BIOMETRIC", async () => {
  const [manifestRaw, rulesRaw, variablesGradle] = await Promise.all([
    read("android/app/src/main/AndroidManifest.xml"),
    read("android/app/src/main/res/xml/data_extraction_rules.xml"),
    read("android/variables.gradle"),
  ]);

  const manifest = stripXmlComments(manifestRaw);
  const rules = stripXmlComments(rulesRaw);

  const minSdk = Number(
    variablesGradle.match(/minSdkVersion\s*=\s*(\d+)/)?.[1] ?? "0",
  );
  expect(minSdk).toBeGreaterThanOrEqual(31);

  expect(manifest).toContain('android:allowBackup="false"');
  expect(manifest).toContain(
    'android:dataExtractionRules="@xml/data_extraction_rules"',
  );
  expect(manifest).not.toContain("android.permission.USE_BIOMETRIC");

  expect(rules).not.toContain("<include");
  for (const section of ["cloud-backup", "device-transfer"] as const) {
    const block = rules.match(
      new RegExp(`<${section}>([\\s\\S]*?)</${section}>`),
    )?.[1];
    expect(block, `missing <${section}>`).toBeDefined();
    for (const domain of STORAGE_DOMAINS) {
      expect(block).toMatch(
        new RegExp(`<exclude\\s+domain="${domain}"\\s+path="\\."\\s*/>`),
      );
    }
  }
});

test("Android build parameterizes versionName and fails closed on missing release signing", async () => {
  const [gradle, androidLane] = await Promise.all([
    read("android/app/build.gradle"),
    read("fastlane/lanes/android.rb"),
  ]);

  expect(gradle).toContain("versionName = configuredVersionName()");
  expect(gradle).toContain('findProperty("tearleadsVersionName")');
  expect(gradle).toContain('System.getenv("ANDROID_VERSION_NAME")');
  expect(gradle).toContain(
    'throw new GradleException("tearleadsVersionName must not be empty")',
  );

  // Release and staging never silently fall back to debug signing.
  expect(gradle).not.toContain(
    "hasReleaseKeystore() ? signingConfigs.release : signingConfigs.debug",
  );
  expect(gradle).toContain('findProperty("tearleadsAllowDebugSigning")');
  expect(gradle).toContain("gradle.taskGraph.whenReady");
  expect(gradle).toContain(
    "if (requiresReleaseSigning && !hasReleaseKeystore() && !allowDebugSigning())",
  );
  expect(gradle).toContain(
    "Android release/staging signing is not configured.",
  );

  // Only local sideload build_release_apk may opt into debug signing; build_release never does.
  const buildReleaseBlock = androidLane.match(
    /lane :build_release do \|options\|([\s\S]*?)\n {2}end/,
  )?.[1];
  expect(buildReleaseBlock).toBeDefined();
  expect(buildReleaseBlock).not.toContain("tearleadsAllowDebugSigning");
  expect(buildReleaseBlock).not.toContain(
    "ANDROID_ALLOW_DEBUG_SIGNING_PROPERTY",
  );
});

test("Capacitor gates TestSystemBanner behind VITE_SHOW_TEST_SYSTEM_WARNING and links the store review packet", async () => {
  const [entry, readme, packet] = await Promise.all([
    read("src/index.tsx"),
    read("README.md"),
    read("docs/store-review-packet.md"),
  ]);

  expect(entry).toContain(
    'import.meta.env.VITE_SHOW_TEST_SYSTEM_WARNING === "true"',
  );
  expect(readme).toContain("docs/store-review-packet.md");
  for (const required of [
    "UIBackgroundModes",
    "ITSAppUsesNonExemptEncryption",
    "FOREGROUND_SERVICE_MEDIA_PLAYBACK",
    "targetSdk = 37",
    "#2248",
    "#4528",
  ]) {
    expect(packet).toContain(required);
  }
});
