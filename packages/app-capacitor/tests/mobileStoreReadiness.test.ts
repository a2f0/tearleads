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
] as const;

test("iOS bundles PrivacyInfo.xcprivacy with verified Required Reason API declarations", async () => {
  const [manifest, project] = await Promise.all([
    read("ios/App/App/PrivacyInfo.xcprivacy"),
    read("ios/App/App.xcodeproj/project.pbxproj"),
  ]);

  expect(manifest).toMatch(/<key>NSPrivacyTracking<\/key>\s*<false\/>/);
  expect(manifest).toMatch(/<key>NSPrivacyTrackingDomains<\/key>\s*<array\/>/);
  expect(manifest).toMatch(
    /<key>NSPrivacyCollectedDataTypes<\/key>\s*<array\/>/,
  );

  // Extract each declared Required Reason API entry in order.
  const entries = [
    ...manifest.matchAll(
      /<dict>\s*<key>NSPrivacyAccessedAPIType<\/key>\s*<string>([^<]+)<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>([\s\S]*?)<\/array>\s*<\/dict>/g,
    ),
  ].map(([, apiType, reasonsBlock = ""]) => ({
    apiType,
    reasons: [...reasonsBlock.matchAll(/<string>([^<]+)<\/string>/g)].map(
      (match) => match[1],
    ),
  }));

  expect(entries).toEqual([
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
