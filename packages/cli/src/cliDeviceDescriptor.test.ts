import { expect, test } from "bun:test";
import { cliDeviceDescriptor } from "./cliDeviceDescriptor";

test("the command line names its operating system without a kernel version", () => {
  expect(cliDeviceDescriptor("darwin")).toEqual({
    os: "macOS",
    platform: "cli",
  });
  expect(cliDeviceDescriptor("linux")).toEqual({
    os: "Linux",
    platform: "cli",
  });
  expect(cliDeviceDescriptor("aix")).toEqual({ os: null, platform: "cli" });
});
