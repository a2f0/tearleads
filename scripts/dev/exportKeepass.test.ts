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
    join(import.meta.dir, "exportKeepass.sh"),
    "export-keepass-script-",
  );
  caller = sandbox.caller;
  mkdirSync(join(caller, "out"));
  writeFileSync(join(caller, "taken.kdbx"), "");
  symlinkSync(join(caller, "nowhere"), join(caller, "dangling.kdbx"));
});

afterAll(() => sandbox.close());

const run = (...args: string[]) => sandbox.run(...args);
const exported = (
  file: string,
  env: string,
  auth = "--key-stdin",
  ...options: string[]
) =>
  [
    "bun [run] [tearleads] [export-keepass]",
    `[--env] [${env}] [${auth}] [${file}]`,
    ...options.map((option) => `[${option}]`),
    "[--trace]",
  ].join(" ");

describe("exportKeepass.sh", () => {
  test("exports with a one-time key, traced, to a new file from the caller's directory", () => {
    const { code, stdout } = run(
      "staging",
      "Family Vault.kdbx",
      "--name",
      "Family Vault (2)",
    );
    expect(code).toBe(0);
    expect(stdout).toEqual([
      ...setup,
      exported(
        `${caller}/Family Vault.kdbx`,
        "staging",
        "--key-stdin",
        "--name=Family Vault (2)",
      ),
    ]);
  });

  test("keeps absolute paths and maps each tier", () => {
    const absolute = join(caller, "out", "vault.kdbx");
    const { code, stdout } = run("prod", absolute, "--name=-old");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toBe(
      exported(absolute, "production", "--key-stdin", "--name=-old"),
    );
    expect(run("dev", "out/vault.kdbx").stdout).toEqual([
      ...setup,
      exported(`${caller}/out/vault.kdbx`, "development"),
    ]);
  });

  test("uses a saved identity with --identity instead of --key-stdin", () => {
    const { code, stdout } = run(
      "staging",
      "vault.kdbx",
      "--identity",
      "Work Vault",
    );
    expect(code).toBe(0);
    expect(stdout.at(-1)).toBe(
      exported(`${caller}/vault.kdbx`, "staging", "--identity=Work Vault"),
    );
  });

  test.each([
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
    [["staging", "vault.kdbx", "--name"], "--name needs a value."],
    [["staging", "vault.kdbx", "--identity="], "--identity needs a value."],
    [
      ["staging", "vault.kdbx", "--identity", "a", "--identity", "b"],
      "Use --identity only once.",
    ],
    [["staging", "vault.kdbx", "--env=prod"], "--env=prod does not apply"],
    [
      ["staging", "vault.kdbx", "--key-stdin"],
      "--key-stdin does not apply: it is the default unless --identity is given.",
    ],
    [["staging", "vault.kdbx", "--key-file", "k"], "Unknown option --key-file"],
    [["staging", "vault.kdbx", "extra"], "Unknown option extra"],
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
    expect(stdout[0]).toStartWith("Usage: scripts/dev/exportKeepass.sh");
  });
});
