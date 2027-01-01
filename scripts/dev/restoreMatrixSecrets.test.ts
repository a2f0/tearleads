import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createTargetCommandFormatter,
  defineInlineDashNameTest,
  defineLauncherRefusalAndHelpTests,
  expectLauncherCommand,
  identityRefusalCases,
  managedFlagRefusalCases,
  launcherSetup as setup,
  useLauncherSandbox,
} from "./launcher.testUtils";

const { caller, run } = useLauncherSandbox(
  "restoreMatrixSecrets.sh",
  "restore-matrix-secrets-script-",
  (dir) => {
    mkdirSync(join(dir, "matrix secrets", "tearleads"), { recursive: true });
    writeFileSync(join(dir, "secrets.env"), "");
    // A clone's .secrets links to its project's folder.
    symlinkSync(
      join(dir, "matrix secrets", "tearleads"),
      join(dir, ".secrets"),
    );
  },
);
const restore = createTargetCommandFormatter(
  "restore-matrix-secrets",
  "--key-stdin",
);

describe("restoreMatrixSecrets.sh", () => {
  test("restores with a one-time key, traced, with the folder from the caller's directory", () => {
    expectLauncherCommand(
      run,
      ["staging", "matrix secrets", "--name", "Matrix Secrets"],
      restore(
        `${caller()}/matrix secrets`,
        "staging",
        "--key-stdin",
        "--name=Matrix Secrets",
      ),
      setup,
    );
  });

  test("keeps absolute paths and links, takes --name=value, and maps each tier", () => {
    const absolute = join(caller(), "matrix secrets");
    expectLauncherCommand(
      run,
      ["prod", absolute, "--name=Secrets"],
      restore(absolute, "production", "--key-stdin", "--name=Secrets"),
    );
    expect(run("dev", ".secrets").stdout).toEqual([
      ...setup,
      restore(`${caller()}/.secrets`, "development"),
    ]);
  });

  defineInlineDashNameTest(run, "matrix secrets");

  test("uses a saved identity with --identity instead of --key-stdin", () => {
    expectLauncherCommand(
      run,
      [
        "staging",
        "matrix secrets",
        "--identity",
        "Work Secrets",
        "--name",
        "Secrets",
      ],
      restore(
        `${caller()}/matrix secrets`,
        "staging",
        "--identity=Work Secrets",
        "--name=Secrets",
      ),
      setup,
    );
    expectLauncherCommand(
      run,
      ["prod", ".secrets", "--identity=abcdef123456"],
      restore(`${caller()}/.secrets`, "production", "--identity=abcdef123456"),
    );
  });

  defineLauncherRefusalAndHelpTests(run, "restoreMatrixSecrets.sh", [
    [["qa", "matrix secrets"], "Usage: scripts/dev/restoreMatrixSecrets.sh"],
    [["staging"], "Usage: scripts/dev/restoreMatrixSecrets.sh"],
    // An unset shell variable must not restore the caller's directory.
    [["staging", ""], "needs the matrix-secrets folder"],
    [["staging", "missing"], "Cannot read the folder"],
    [["staging", "secrets.env"], "Cannot read the folder"],
    [["staging", "matrix secrets", "--name"], "--name needs a value."],
    ...identityRefusalCases(["staging", "matrix secrets"]),
    ...managedFlagRefusalCases(["staging", "matrix secrets"], {
      inlineEnv: true,
    }),
    [
      ["staging", "matrix secrets", "--key-file", "vault.keyx"],
      "Unknown option --key-file",
    ],
    [["staging", "matrix secrets", "--nmae", "Vault"], "Unknown option --nmae"],
    [["staging", "matrix secrets", "extra"], "Unknown option extra"],
  ]);
});
