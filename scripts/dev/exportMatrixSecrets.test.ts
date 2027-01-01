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
  "exportMatrixSecrets.sh",
  "export-matrix-secrets-script-",
  (dir) => {
    mkdirSync(join(dir, "empty"));
    mkdirSync(join(dir, "full"));
    writeFileSync(join(dir, "full", ".DS_Store"), "");
    writeFileSync(join(dir, "secrets.env"), "");
    // A clone's .secrets links to its project's folder, here an empty one.
    symlinkSync(join(dir, "empty"), join(dir, ".secrets"));
  },
);

describe("exportMatrixSecrets.sh", () => {
  defineExportLauncherHappyPathTests(sandbox, {
    subcommand: "export-matrix-secrets",
    relativeTestTitle:
      "exports with a one-time key, traced, into a new folder from the caller's directory",
    relativeInput: "matrix secrets",
    relativeName: "Matrix Secrets",
    absoluteTestTitle:
      "keeps absolute paths and links to empty folders, and maps each tier",
    absoluteParts: ["empty"],
    devInput: ".secrets",
    identityInput: "out",
    identityValue: "Work Secrets",
  });

  defineLauncherRefusalAndHelpTests(sandbox.run, "exportMatrixSecrets.sh", [
    [["qa", "out"], "Usage: scripts/dev/exportMatrixSecrets.sh"],
    [["staging"], "Usage: scripts/dev/exportMatrixSecrets.sh"],
    // An unset shell variable must not export into the caller's directory.
    [["staging", ""], "needs the folder to export into; got an empty path."],
    [["staging", "full"], "full is not empty; export into a new or empty"],
    [["staging", "secrets.env"], "secrets.env is a file; pass a folder"],
    ...exportSharedRefusalCases(["staging", "out"]),
    [["staging", "out", "--force"], "Unknown option --force"],
    [["staging", "out", "extra"], "Unknown option extra"],
  ]);
});
