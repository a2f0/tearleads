import { describe, expect, test } from "bun:test";
import {
  createTargetCommandFormatter,
  defineLauncherRefusalAndHelpTests,
  expectLauncherCommand,
  identityRefusalCases,
  managedFlagRefusalCases,
  launcherSetup as setup,
  useLauncherSandbox,
} from "./launcher.testUtils";

const { caller, run } = useLauncherSandbox("backup.sh", "backup-script-");
const backedUp = createTargetCommandFormatter("backup");

describe("backup.sh", () => {
  test("exports with a one-time key by default and resolves relative output paths from caller cwd", () => {
    expectLauncherCommand(
      run,
      ["staging", "My Backup.tbu", "--no-blobs"],
      backedUp(
        `${caller()}/My Backup.tbu`,
        "staging",
        "--key-stdin",
        "--no-blobs",
      ),
      setup,
    );
  });

  test("defaults output directory to caller cwd when output-file is omitted and maps each tier", () => {
    expect(run("prod").stdout).toEqual([
      ...setup,
      backedUp(caller(), "production", "--key-stdin"),
    ]);
    expect(run("dev", "--no-password", "--ephemeral").stdout).toEqual([
      ...setup,
      backedUp(
        caller(),
        "development",
        "--key-stdin",
        "--no-password",
        "--ephemeral",
      ),
    ]);
  });

  test("uses a saved identity with --identity or --offline instead of --key-stdin", () => {
    expectLauncherCommand(
      run,
      ["staging", "out.tbu", "--identity", "Work Vault", "--force"],
      backedUp(
        `${caller()}/out.tbu`,
        "staging",
        "--identity=Work Vault",
        "--force",
      ),
    );
    expectLauncherCommand(
      run,
      ["prod", "--offline", "--no-password"],
      backedUp(caller(), "production", undefined, "--offline", "--no-password"),
    );
  });

  test("passes --org inline so values starting with - stay values", () => {
    const { code, stdout } = run("staging", "--org", "org-123");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toEndWith("[--trace] [--org=org-123]");
  });

  defineLauncherRefusalAndHelpTests(
    run,
    "backup.sh",
    [
      [[], "Usage: scripts/dev/backup.sh"],
      [["qa"], "Usage: scripts/dev/backup.sh"],
      ...identityRefusalCases(["staging"]),
      [["staging", "--org"], "--org needs a value."],
      [["staging", "--org="], "--org needs a value."],
      [
        ["staging", "--offline", "--ephemeral"],
        "--offline cannot be combined with --ephemeral.",
      ],
      [
        ["staging", "--offline", "--org", "org-1"],
        "--offline cannot be combined with --org.",
      ],
      ...managedFlagRefusalCases(["staging"], {
        keyStdinMessage: "--key-stdin does not apply",
      }),
      [["staging", "--bogus"], "Unknown option --bogus"],
      [["staging", "a.tbu", "b.tbu"], "Unknown option b.tbu"],
    ],
    "refuses %j before building or prompting",
  );
});
