import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  defineLauncherRefusalAndHelpTests,
  expectLauncherCommand,
  formatTearleadsCommand,
  identityRefusalCases,
  managedFlagRefusalCases,
  launcherSetup as setup,
  useLauncherSandbox,
} from "./launcher.testUtils";

const { caller, run } = useLauncherSandbox(
  "seedSyncRefusals.sh",
  "seed-sync-refusals-script-",
);

const seedRefusals = (
  env: string,
  output: string,
  auth = "--key-stdin",
  extra: readonly string[] = [],
  acceptTerms = true,
) =>
  formatTearleadsCommand(
    "seed-sync-refusals",
    "--env",
    env,
    auth,
    output,
    ...(acceptTerms ? ["--accept-terms"] : []),
    ...extra,
    "--trace",
  );

describe("seedSyncRefusals.sh", () => {
  test.each([
    ["dev", "development"],
    ["staging", "staging"],
    ["prod", "production"],
  ])(
    "seeds %s into the caller's working directory encrypted by default",
    (tier, env) => {
      expectLauncherCommand(run, [tier], seedRefusals(env, caller()), setup);
    },
  );

  test("resolves relative and absolute output paths and forwards options", () => {
    const relative = run(
      "dev",
      "refusals.tbu",
      "--identity",
      "Dev Account",
      "--force",
      "--skip-remote",
      "--no-password",
    );
    expect(relative).toMatchObject({
      code: 0,
      stdout: [
        ...setup,
        seedRefusals(
          "development",
          join(caller(), "refusals.tbu"),
          "--identity=Dev Account",
          ["--force", "--skip-remote", "--no-password"],
          false,
        ),
      ],
    });

    const stagingUnencrypted = run(
      "staging",
      "/tmp/custom-refusals.tbu",
      "--identity=abcdef123456",
      "--no-password",
    );
    expect(stagingUnencrypted).toMatchObject({
      code: 0,
      stdout: [
        ...setup,
        seedRefusals(
          "staging",
          "/tmp/custom-refusals.tbu",
          "--identity=abcdef123456",
          ["--no-password"],
        ),
      ],
    });
  });

  defineLauncherRefusalAndHelpTests(run, "seedSyncRefusals.sh", [
    [[], "Usage: scripts/dev/seedSyncRefusals.sh"],
    [["qa"], "Usage: scripts/dev/seedSyncRefusals.sh"],
    [["staging", "out.tbu", "extra"], "Unknown option extra"],
    ...identityRefusalCases(["staging"]),
    ...managedFlagRefusalCases(["staging"]),
    [
      ["prod", "--no-password"],
      "--no-password is not allowed on prod; omit it to export an encrypted archive.",
    ],
    [["staging", "--bogus"], "Unknown option --bogus"],
  ]);
});
