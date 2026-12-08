import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createLauncherSandbox,
  type LauncherSandbox,
  launcherSetup as setup,
} from "./launcher.testUtils";

let sandbox: LauncherSandbox;
let caller = "";

beforeAll(() => {
  sandbox = createLauncherSandbox(
    join(import.meta.dir, "exportMatrixSecrets.sh"),
    "export-matrix-secrets-script-",
  );
  caller = sandbox.caller;
  mkdirSync(join(caller, "empty"));
  mkdirSync(join(caller, "full"));
  writeFileSync(join(caller, "full", ".DS_Store"), "");
  writeFileSync(join(caller, "secrets.env"), "");
  // A clone's .secrets links to its project's folder, here an empty one.
  symlinkSync(join(caller, "empty"), join(caller, ".secrets"));
});

afterAll(() => sandbox.close());

const run = (...args: string[]) => sandbox.run(...args);
const exported = (
  directory: string,
  env: string,
  auth = "--key-stdin",
  ...options: string[]
) =>
  [
    "bun [run] [tearleads] [export-matrix-secrets]",
    `[--env] [${env}] [${auth}] [${directory}]`,
    ...options.map((option) => `[${option}]`),
    "[--trace]",
  ].join(" ");

describe("exportMatrixSecrets.sh", () => {
  test("exports with a one-time key, traced, into a new folder from the caller's directory", () => {
    const { code, stdout } = run(
      "staging",
      "matrix secrets",
      "--name",
      "Matrix Secrets",
    );
    expect(code).toBe(0);
    expect(stdout).toEqual([
      ...setup,
      exported(
        `${caller}/matrix secrets`,
        "staging",
        "--key-stdin",
        "--name=Matrix Secrets",
      ),
    ]);
  });

  test("keeps absolute paths and links to empty folders, and maps each tier", () => {
    const absolute = join(caller, "empty");
    const { code, stdout } = run("prod", absolute, "--name=-old");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toBe(
      exported(absolute, "production", "--key-stdin", "--name=-old"),
    );
    expect(run("dev", ".secrets").stdout).toEqual([
      ...setup,
      exported(`${caller}/.secrets`, "development"),
    ]);
  });

  test("uses a saved identity with --identity instead of --key-stdin", () => {
    const { code, stdout } = run(
      "staging",
      "out",
      "--identity",
      "Work Secrets",
    );
    expect(code).toBe(0);
    expect(stdout.at(-1)).toBe(
      exported(`${caller}/out`, "staging", "--identity=Work Secrets"),
    );
  });

  test.each([
    [["qa", "out"], "Usage: scripts/dev/exportMatrixSecrets.sh"],
    [["staging"], "Usage: scripts/dev/exportMatrixSecrets.sh"],
    // An unset shell variable must not export into the caller's directory.
    [["staging", ""], "needs the folder to export into; got an empty path."],
    [["staging", "full"], "full is not empty; export into a new or empty"],
    [["staging", "secrets.env"], "secrets.env is a file; pass a folder"],
    [["staging", "out", "--name"], "--name needs a value."],
    [["staging", "out", "--identity="], "--identity needs a value."],
    [
      ["staging", "out", "--identity", "a", "--identity", "b"],
      "Use --identity only once.",
    ],
    [["staging", "out", "--env=prod"], "--env=prod does not apply"],
    [
      ["staging", "out", "--key-stdin"],
      "--key-stdin does not apply: it is the default unless --identity is given.",
    ],
    [["staging", "out", "--force"], "Unknown option --force"],
    [["staging", "out", "extra"], "Unknown option extra"],
  ])(
    "refuses %j before building or asking for the recovery key",
    (args, message) => {
      const { code, stderr, stdout } = run(...args);
      expect(code).toBe(1);
      expect(stderr).toContain(message);
      expect(stdout).toEqual([""]);
    },
  );

  test("--help prints the usage", () => {
    const { code, stdout } = run("--help");
    expect(code).toBe(0);
    expect(stdout[0]).toStartWith("Usage: scripts/dev/exportMatrixSecrets.sh");
  });
});
