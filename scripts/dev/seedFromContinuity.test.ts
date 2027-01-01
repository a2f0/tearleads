import { describe, expect, test } from "bun:test";
import {
  defineLauncherRefusalAndHelpTests,
  expectLauncherCommand,
  formatTearleadsCommand,
  identityRefusalCases,
  managedFlagRefusalCases,
  continuitySeedSetup as setup,
  useLauncherSandbox,
} from "./launcher.testUtils";

const { run } = useLauncherSandbox(
  "seedFromContinuity.sh",
  "seed-from-continuity-script-",
);

const seed = (env: string, auth = "--key-stdin") =>
  formatTearleadsCommand(
    "seed",
    "--env",
    env,
    auth,
    "--roster",
    "--accept-terms",
    "--trace",
  );

describe("seedFromContinuity.sh", () => {
  test.each([
    ["dev", "development"],
    ["staging", "staging"],
    ["prod", "production"],
  ])("seeds %s with a one-time key, its roster, and tracing", (tier, env) => {
    expectLauncherCommand(run, [tier], seed(env), setup);
  });

  test("seeds with --identity instead of --key-stdin when requested", () => {
    expect(run("staging", "--identity", "Work Account")).toMatchObject({
      code: 0,
      stdout: [...setup, seed("staging", "--identity=Work Account")],
    });
    expect(run("prod", "--identity=abcdef123456")).toMatchObject({
      code: 0,
      stdout: [...setup, seed("production", "--identity=abcdef123456")],
    });
  });

  defineLauncherRefusalAndHelpTests(run, "seedFromContinuity.sh", [
    [[], "Usage: scripts/dev/seedFromContinuity.sh"],
    [["qa"], "Usage: scripts/dev/seedFromContinuity.sh"],
    [["staging", "extra"], "Unknown option extra"],
    ...identityRefusalCases(["staging"]),
    ...managedFlagRefusalCases(["staging"]),
  ]);
});
