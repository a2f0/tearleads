import { afterAll, beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  createRealTempDir,
  REPO_ROOT,
  removeDir,
  runCapturedProcess,
  writeExecutable,
  writeLoggingShims,
} from "./support/shellScriptTestKit";

const runMaestroTestsScript = resolve(
  REPO_ROOT,
  "scripts/testing/runMaestroTests.sh",
);

const bootedUdid = "DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD";
const oldIphone16Udid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const iphone16ProUdid = "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB";
const newIphone16Udid = "CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC";
const watchUdid = "EEEEEEEE-EEEE-EEEE-EEEE-EEEEEEEEEEEE";

const availableDevices = [
  "-- iOS 18.0 --",
  `    iPhone 16 (${oldIphone16Udid}) (Shutdown)`,
  `    iPhone 16 Pro (${iphone16ProUdid}) (Shutdown)`,
  "-- iOS 26.2 --",
  `    iPhone 16 (${newIphone16Udid}) (Shutdown)`,
].join("\n");

let shimDirectory = "";

function environmentValue(name: string) {
  return process.env[name];
}

beforeAll(async () => {
  shimDirectory = await createRealTempDir("tearleads-maestro-shims-");
  await writeLoggingShims(
    shimDirectory,
    ["maestro", "bun", "bunx", "xcodebuild", "gradle", "java"],
    "MAESTRO_TEST_LOG",
  );
  await writeExecutable(
    resolve(shimDirectory, "xcrun"),
    [
      "#!/bin/sh",
      'printf \'xcrun:%s\\n\' "$*" >> "$MAESTRO_TEST_LOG"',
      'if [ "$1" = "simctl" ] && [ "$2" = "list" ] && [ "$4" = "booted" ]; then',
      "  printf '%s\\n' \"$SHIM_SIMCTL_BOOTED\"",
      'elif [ "$1" = "simctl" ] && [ "$2" = "list" ] && [ "$4" = "available" ]; then',
      "  printf '%s\\n' \"$SHIM_SIMCTL_AVAILABLE\"",
      "fi",
    ].join("\n"),
  );
  await writeExecutable(
    resolve(shimDirectory, "adb"),
    [
      "#!/bin/sh",
      'printf \'adb[%s]:%s\\n\' "$ANDROID_SERIAL" "$*" >> "$MAESTRO_TEST_LOG"',
      'if [ "$1" = "devices" ]; then',
      "  printf 'List of devices attached\\n%s\\n' \"$SHIM_ADB_DEVICES\"",
      "fi",
    ].join("\n"),
  );
});

afterAll(async () => {
  await removeDir(shimDirectory);
});

async function runScript(options: {
  platform: string;
  booted?: string;
  adbDevices?: string;
  iosSimulator?: string;
}) {
  const logDir = await createRealTempDir("tearleads-maestro-log-");
  const logPath = resolve(logDir, "invocations.log");
  await Bun.write(logPath, "");
  try {
    const { exitCode, stderr } = await runCapturedProcess(
      ["sh", runMaestroTestsScript, options.platform],
      {
        env: {
          ...process.env,
          PATH: `${shimDirectory}:${environmentValue("PATH") ?? ""}`,
          MAESTRO_TEST_LOG: logPath,
          SHIM_SIMCTL_BOOTED: options.booted ?? "== Devices ==",
          SHIM_SIMCTL_AVAILABLE: availableDevices,
          SHIM_ADB_DEVICES: options.adbDevices ?? "",
          MAESTRO_IOS_SIMULATOR: options.iosSimulator,
          JAVA_HOME: undefined,
        },
        ignoreStdout: true,
      },
    );
    const log = await Bun.file(logPath).text();
    return { exitCode, stderr, log };
  } finally {
    await removeDir(logDir);
  }
}

function maestroLines(log: string) {
  return log.split("\n").filter((line) => line.startsWith("maestro:"));
}

function expectedIosFlows(udid: string) {
  return [
    `maestro:--platform ios --device ${udid} test maestro/first-identity-offline.yaml`,
    `maestro:--platform ios --device ${udid} test maestro/offline-second-identity.yaml`,
  ];
}

test("an explicit iOS selector wins over a booted simulator", async () => {
  const { exitCode, stderr, log } = await runScript({
    platform: "ios",
    booted: `-- iOS 18.5 --\n    iPhone 16 (${bootedUdid}) (Booted)`,
    iosSimulator: "iPhone 16 Pro",
  });
  expect(exitCode, stderr).toBe(0);
  expect(log).toContain(`xcrun:simctl bootstatus ${iphone16ProUdid} -b`);
  expect(log).toContain(`xcrun:simctl install ${iphone16ProUdid}`);
  expect(maestroLines(log)).toEqual(expectedIosFlows(iphone16ProUdid));
});

test("without a selector a booted simulator is reused", async () => {
  const { exitCode, stderr, log } = await runScript({
    platform: "ios",
    booted: `-- iOS 18.5 --\n    iPhone 16 (${bootedUdid}) (Booted)`,
  });
  expect(exitCode, stderr).toBe(0);
  expect(maestroLines(log)).toEqual(expectedIosFlows(bootedUdid));
});

test("with nothing booted the newest iPhone 16 runtime is used", async () => {
  const { exitCode, stderr, log } = await runScript({ platform: "ios" });
  expect(exitCode, stderr).toBe(0);
  expect(log).toContain(`xcrun:simctl bootstatus ${newIphone16Udid} -b`);
  expect(maestroLines(log)).toEqual(expectedIosFlows(newIphone16Udid));
});

test("an unknown iOS selector fails before running flows", async () => {
  const { exitCode, stderr, log } = await runScript({
    platform: "ios",
    booted: `-- iOS 18.5 --\n    iPhone 16 (${bootedUdid}) (Booted)`,
    iosSimulator: "Ghost Phone",
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain("No available simulator named 'Ghost Phone'");
  expect(maestroLines(log)).toEqual([]);
});

test("a booted non-iOS simulator is never selected", async () => {
  const { exitCode, stderr, log } = await runScript({
    platform: "ios",
    booted: `-- watchOS 11.5 --\n    Apple Watch Series 10 (${watchUdid}) (Booted)`,
  });
  expect(exitCode, stderr).toBe(0);
  expect(log).not.toContain(watchUdid);
  expect(maestroLines(log)).toEqual(expectedIosFlows(newIphone16Udid));
});

test("android refuses to run against a physical device", async () => {
  const { exitCode, stderr, log } = await runScript({
    platform: "android",
    adbDevices: "R5CN300XYZA\tdevice",
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain("physical devices are refused");
  expect(maestroLines(log)).toEqual([]);
  expect(log).not.toContain(":install");
});

test("android pins the emulator serial for adb and maestro", async () => {
  const { exitCode, stderr, log } = await runScript({
    platform: "android",
    adbDevices: "R5CN300XYZA\tdevice\nemulator-5554\tdevice",
  });
  expect(exitCode, stderr).toBe(0);
  expect(log).toContain(
    "adb[emulator-5554]:install -r android/app/build/outputs/apk/debug/app-debug.apk",
  );
  expect(maestroLines(log)).toEqual([
    "maestro:--platform android --device emulator-5554 test maestro/first-identity-offline.yaml",
    "maestro:--platform android --device emulator-5554 test maestro/offline-second-identity.yaml",
  ]);
});
