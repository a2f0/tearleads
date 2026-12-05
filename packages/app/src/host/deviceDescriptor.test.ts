import { afterEach, expect, test } from "bun:test";
import { UNKNOWN_ENVIRONMENT_VALUE } from "../utils/userAgentOs";
import {
  describeDeviceOs,
  describeDevicePlatform,
  detectDeviceDescriptor,
  sealableDeviceDescriptor,
} from "./deviceDescriptor";

afterEach(() => {
  delete window.Capacitor;
});

test("the platform follows the native shell, then the build target", () => {
  expect(describeDevicePlatform("capacitor", "ios")).toBe("ios");
  expect(describeDevicePlatform("capacitor", "android")).toBe("android");
  expect(describeDevicePlatform("electrobun", null)).toBe("desktop");
  expect(describeDevicePlatform("capacitor", null)).toBe("web");
  expect(describeDevicePlatform("web", null)).toBe("web");
  expect(describeDevicePlatform(undefined, null)).toBe("web");
});

test("the operating system reads from the user agent without guessing", () => {
  const cases: Array<
    [string, Parameters<typeof describeDeviceOs>, string | null]
  > = [
    [
      "a versioned name",
      ["web", { name: "Windows", version: "11" }],
      "Windows 11",
    ],
    [
      "a frozen macOS version",
      ["desktop", { name: "macOS", version: "10.15.7" }],
      "macOS",
    ],
    [
      "a hinted macOS version",
      ["desktop", { name: "macOS", version: "15.2" }],
      "macOS 15.2",
    ],
    [
      "an iPad asking for desktop sites",
      ["ios", { name: "macOS", version: "10.15.7" }],
      "iPadOS",
    ],
    [
      "an unknown system",
      [
        "web",
        { name: UNKNOWN_ENVIRONMENT_VALUE, version: UNKNOWN_ENVIRONMENT_VALUE },
      ],
      null,
    ],
  ];
  for (const [name, args, expected] of cases) {
    expect([name, describeDeviceOs(...args)]).toEqual([name, expected]);
  }
});

test("an operating system that cannot be sealed is left out", () => {
  expect(sealableDeviceDescriptor("web", "  Windows 11 ")).toEqual({
    os: "Windows 11",
    platform: "web",
  });
  expect(sealableDeviceDescriptor("web", "x".repeat(65))).toEqual({
    os: null,
    platform: "web",
  });
  expect(sealableDeviceDescriptor("web", "Linux\u0007")).toEqual({
    os: null,
    platform: "web",
  });
  expect(sealableDeviceDescriptor("web", "   ")).toEqual({
    os: null,
    platform: "web",
  });
});

test("detection combines the shell and the browser", async () => {
  window.Capacitor = {
    getPlatform: () => "android",
    isNativePlatform: () => true,
  };
  const descriptor = await detectDeviceDescriptor("capacitor");
  expect(descriptor.platform).toBe("android");
  expect(descriptor.os === null || typeof descriptor.os === "string").toBe(
    true,
  );
});
