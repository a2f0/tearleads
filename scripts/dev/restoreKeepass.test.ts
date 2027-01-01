import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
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
  "restoreKeepass.sh",
  "restore-keepass-script-",
  (dir) => {
    writeFileSync(join(dir, "My Vault.kdbx"), "");
    writeFileSync(join(dir, "vault.keyx"), "");
  },
);
const restored = createTargetCommandFormatter("restore-keepass", "--key-stdin");

describe("restoreKeepass.sh", () => {
  test("restores with a one-time key, traced, with paths from the caller's directory", () => {
    expectLauncherCommand(
      run,
      [
        "staging",
        "My Vault.kdbx",
        "--name",
        "Family Vault",
        "--key-file",
        "vault.keyx",
      ],
      restored(
        `${caller()}/My Vault.kdbx`,
        "staging",
        "--key-stdin",
        "--name=Family Vault",
        "--key-file",
        `${caller()}/vault.keyx`,
      ),
      setup,
    );
  });

  test("keeps absolute paths, takes --flag=value forms, and maps each tier", () => {
    const file = join(caller(), "My Vault.kdbx");
    expectLauncherCommand(
      run,
      ["prod", file, "--name=Vault", "--key-file=vault.keyx"],
      restored(
        file,
        "production",
        "--key-stdin",
        "--name=Vault",
        `--key-file=${caller()}/vault.keyx`,
      ),
    );
    expect(run("dev", "My Vault.kdbx").stdout).toEqual([
      ...setup,
      restored(file, "development"),
    ]);
  });

  defineInlineDashNameTest(run, "My Vault.kdbx");

  test("uses a saved identity with --identity instead of --key-stdin", () => {
    expectLauncherCommand(
      run,
      [
        "staging",
        "My Vault.kdbx",
        "--identity",
        "Work Vault",
        "--name",
        "Vault",
      ],
      restored(
        `${caller()}/My Vault.kdbx`,
        "staging",
        "--identity=Work Vault",
        "--name=Vault",
      ),
      setup,
    );
    expectLauncherCommand(
      run,
      ["prod", "My Vault.kdbx", "--identity=abcdef123456"],
      restored(
        `${caller()}/My Vault.kdbx`,
        "production",
        "--identity=abcdef123456",
      ),
    );
  });

  defineLauncherRefusalAndHelpTests(run, "restoreKeepass.sh", [
    [["qa", "My Vault.kdbx"], "Usage: scripts/dev/restoreKeepass.sh"],
    [["staging"], "Usage: scripts/dev/restoreKeepass.sh"],
    [["staging", "missing.kdbx"], "Cannot read"],
    [["staging", "My Vault.kdbx", "--key-file"], "--key-file needs a value."],
    [["staging", "My Vault.kdbx", "--name"], "--name needs a value."],
    ...identityRefusalCases(["staging", "My Vault.kdbx"]),
    [["staging", "My Vault.kdbx", "--key-file", "nope.keyx"], "Cannot read"],
    [["staging", "My Vault.kdbx", "--key-file=nope.keyx"], "Cannot read"],
    ...managedFlagRefusalCases(["staging", "My Vault.kdbx"], {
      inlineEnv: true,
    }),
    [["staging", "My Vault.kdbx", "--nmae", "Vault"], "Unknown option --nmae"],
    [["staging", "My Vault.kdbx", "extra"], "Unknown option extra"],
  ]);
});
