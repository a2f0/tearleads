import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createTargetCommandFormatter,
  defineLauncherRefusalAndHelpTests,
  expectLauncherCommand,
  identityRefusalCases,
  managedFlagRefusalCases,
  launcherSetup as setup,
  useLauncherSandbox,
} from "./launcher.testUtils";

const { caller, run } = useLauncherSandbox(
  "restore.sh",
  "restore-script-",
  (dir) => {
    writeFileSync(join(dir, "My Backup.tbu"), "placeholder");
  },
);
const restored = createTargetCommandFormatter("restore");

describe("restore.sh", () => {
  test("restores a relative backup path into the chosen tier with --trace", () => {
    expectLauncherCommand(
      run,
      ["staging", "My Backup.tbu", "--force"],
      restored(`${caller()}/My Backup.tbu`, "staging", undefined, "--force"),
      setup,
    );
  });

  test("supports --identity, --inspect, absolute paths, and tier mapping", () => {
    const file = join(caller(), "My Backup.tbu");
    expectLauncherCommand(
      run,
      ["prod", file, "--identity", "Work Vault"],
      restored(file, "production", "--identity=Work Vault"),
    );
    expectLauncherCommand(
      run,
      ["dev", "My Backup.tbu", "--inspect"],
      restored(file, "development", undefined, "--inspect"),
    );

    const help = run("prod", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout.join("\n")).toContain("Usage: scripts/dev/restore.sh");
  });

  defineLauncherRefusalAndHelpTests(
    run,
    "restore.sh",
    [
      [["qa", "My Backup.tbu"], "Usage: scripts/dev/restore.sh"],
      [["staging"], "Usage: scripts/dev/restore.sh"],
      [["staging", "missing.tbu"], "Cannot read"],
      ...identityRefusalCases(["staging", "My Backup.tbu"], {
        includeInlineEmpty: false,
      }),
      [
        ["staging", "My Backup.tbu", "--inspect", "--force"],
        "--inspect cannot be combined with --force.",
      ],
      [
        ["staging", "My Backup.tbu", "--inspect", "--identity", "work"],
        "--inspect cannot be combined with --identity.",
      ],
      ...managedFlagRefusalCases(["staging", "My Backup.tbu"], {
        keyStdinMessage: "--key-stdin does not apply",
      }),
      [
        ["staging", "My Backup.tbu", "--ephemeral"],
        "--ephemeral does not apply",
      ],
      [["staging", "My Backup.tbu", "--bogus"], "Unknown option --bogus"],
      [["staging", "My Backup.tbu", "extra"], "Unknown option extra"],
    ],
    "refuses %j before building",
  );
});
