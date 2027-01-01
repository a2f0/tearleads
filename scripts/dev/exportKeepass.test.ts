import { describe } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  defineExportLauncherHappyPathTests,
  defineLauncherRefusalAndHelpTests,
  exportSharedRefusalCases,
  useLauncherSandbox,
} from "./launcher.testUtils";

const sandbox = useLauncherSandbox(
  "exportKeepass.sh",
  "export-keepass-script-",
  (dir) => {
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "taken.kdbx"), "");
    symlinkSync(join(dir, "nowhere"), join(dir, "dangling.kdbx"));
  },
);

describe("exportKeepass.sh", () => {
  defineExportLauncherHappyPathTests(sandbox, {
    subcommand: "export-keepass",
    relativeTestTitle:
      "exports with a one-time key, traced, to a new file from the caller's directory",
    relativeInput: "Family Vault.kdbx",
    relativeName: "Family Vault (2)",
    absoluteTestTitle: "keeps absolute paths and maps each tier",
    absoluteParts: ["out", "vault.kdbx"],
    devInput: "out/vault.kdbx",
    identityInput: "vault.kdbx",
    identityValue: "Work Vault",
  });

  defineLauncherRefusalAndHelpTests(sandbox.run, "exportKeepass.sh", [
    [["qa", "vault.kdbx"], "Usage: scripts/dev/exportKeepass.sh"],
    [["staging"], "Usage: scripts/dev/exportKeepass.sh"],
    // An unset shell variable must not export into the caller's directory.
    [
      ["staging", ""],
      "needs the .kdbx file to export into; got an empty path.",
    ],
    [["staging", "taken.kdbx"], "taken.kdbx already exists; export to a new"],
    [["staging", "dangling.kdbx"], "dangling.kdbx already exists"],
    [["staging", "missing/vault.kdbx"], "missing to write vault.kdbx into."],
    ...exportSharedRefusalCases(["staging", "vault.kdbx"]),
    [["staging", "vault.kdbx", "--key-file", "k"], "Unknown option --key-file"],
    [["staging", "vault.kdbx", "extra"], "Unknown option extra"],
  ]);
});
