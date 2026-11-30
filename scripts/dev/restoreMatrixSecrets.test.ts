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
    join(import.meta.dir, "restoreMatrixSecrets.sh"),
    "restore-matrix-secrets-script-",
  );
  caller = sandbox.caller;
  mkdirSync(join(caller, "matrix secrets", "tearleads"), { recursive: true });
  writeFileSync(join(caller, "secrets.env"), "");
  // A clone's .secrets links to its project's folder.
  symlinkSync(
    join(caller, "matrix secrets", "tearleads"),
    join(caller, ".secrets"),
  );
});

afterAll(() => sandbox.close());

const run = (...args: string[]) => sandbox.run(...args);
const restore = (
  directory: string,
  env: string,
  auth = "--key-stdin",
  ...options: string[]
) =>
  [
    "bun [run] [tearleads] [restore-matrix-secrets]",
    `[${directory}] [--env] [${env}] [${auth}] [--trace]`,
    ...options.map((option) => `[${option}]`),
  ].join(" ");

describe("restoreMatrixSecrets.sh", () => {
  test("restores with a one-time key, traced, with the folder from the caller's directory", () => {
    const { code, stdout } = run(
      "staging",
      "matrix secrets",
      "--name",
      "Matrix Secrets",
    );
    expect(code).toBe(0);
    expect(stdout).toEqual([
      ...setup,
      restore(
        `${caller}/matrix secrets`,
        "staging",
        "--key-stdin",
        "--name=Matrix Secrets",
      ),
    ]);
  });

  test("keeps absolute paths and links, takes --name=value, and maps each tier", () => {
    const absolute = join(caller, "matrix secrets");
    const { code, stdout } = run("prod", absolute, "--name=Secrets");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toBe(
      restore(absolute, "production", "--key-stdin", "--name=Secrets"),
    );
    expect(run("dev", ".secrets").stdout).toEqual([
      ...setup,
      restore(`${caller}/.secrets`, "development"),
    ]);
  });

  test("passes a --name value inline, so one starting with - stays a name", () => {
    const { code, stdout } = run("staging", "matrix secrets", "--name", "-old");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toEndWith("[--trace] [--name=-old]");
  });

  test("uses a saved identity with --identity instead of --key-stdin", () => {
    const spaced = run(
      "staging",
      "matrix secrets",
      "--identity",
      "Work Secrets",
      "--name",
      "Secrets",
    );
    expect(spaced.code).toBe(0);
    expect(spaced.stdout).toEqual([
      ...setup,
      restore(
        `${caller}/matrix secrets`,
        "staging",
        "--identity=Work Secrets",
        "--name=Secrets",
      ),
    ]);

    const inline = run("prod", ".secrets", "--identity=abcdef123456");
    expect(inline.code).toBe(0);
    expect(inline.stdout.at(-1)).toBe(
      restore(`${caller}/.secrets`, "production", "--identity=abcdef123456"),
    );
  });

  test.each([
    [["qa", "matrix secrets"], "Usage: scripts/dev/restoreMatrixSecrets.sh"],
    [["staging"], "Usage: scripts/dev/restoreMatrixSecrets.sh"],
    // An unset shell variable must not restore the caller's directory.
    [["staging", ""], "needs the matrix-secrets folder"],
    [["staging", "missing"], "Cannot read the folder"],
    [["staging", "secrets.env"], "Cannot read the folder"],
    [["staging", "matrix secrets", "--name"], "--name needs a value."],
    [["staging", "matrix secrets", "--identity"], "--identity needs a value."],
    [
      ["staging", "matrix secrets", "--identity", "   "],
      "--identity needs a value.",
    ],
    [["staging", "matrix secrets", "--identity="], "--identity needs a value."],
    [
      ["staging", "matrix secrets", "--identity", "a", "--identity", "b"],
      "Use --identity only once.",
    ],
    [["staging", "matrix secrets", "--env", "prod"], "--env does not apply"],
    [["staging", "matrix secrets", "--env=prod"], "--env=prod does not apply"],
    [
      ["staging", "matrix secrets", "--api-url", "http://127.0.0.1:1"],
      "--api-url does not apply",
    ],
    [
      ["staging", "matrix secrets", "--key-stdin"],
      "--key-stdin does not apply: it is the default unless --identity is given.",
    ],
    [
      ["staging", "matrix secrets", "--key-file", "vault.keyx"],
      "Unknown option --key-file",
    ],
    [["staging", "matrix secrets", "--nmae", "Vault"], "Unknown option --nmae"],
    [["staging", "matrix secrets", "extra"], "Unknown option extra"],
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
    expect(stdout[0]).toStartWith("Usage: scripts/dev/restoreMatrixSecrets.sh");
  });
});
