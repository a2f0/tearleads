import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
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
    join(import.meta.dir, "restoreKeepass.sh"),
    "restore-keepass-script-",
  );
  caller = sandbox.caller;
  writeFileSync(join(caller, "My Vault.kdbx"), "");
  writeFileSync(join(caller, "vault.keyx"), "");
});

afterAll(() => sandbox.close());

const run = (...args: string[]) => sandbox.run(...args);

describe("restoreKeepass.sh", () => {
  test("restores with a one-time key, traced, with paths from the caller's directory", () => {
    const { code, stdout } = run(
      "staging",
      "My Vault.kdbx",
      "--name",
      "Family Vault",
      "--key-file",
      "vault.keyx",
    );
    expect(code).toBe(0);
    expect(stdout).toEqual([
      ...setup,
      `bun [run] [tearleads] [restore-keepass] [${caller}/My Vault.kdbx] [--env] [staging] [--key-stdin] [--trace] [--name=Family Vault] [--key-file] [${caller}/vault.keyx]`,
    ]);
  });

  test("keeps absolute paths, takes --flag=value forms, and maps each tier", () => {
    const { code, stdout } = run(
      "prod",
      join(caller, "My Vault.kdbx"),
      "--name=Vault",
      "--key-file=vault.keyx",
    );
    expect(code).toBe(0);
    expect(stdout.at(-1)).toBe(
      `bun [run] [tearleads] [restore-keepass] [${caller}/My Vault.kdbx] [--env] [production] [--key-stdin] [--trace] [--name=Vault] [--key-file=${caller}/vault.keyx]`,
    );
    expect(run("dev", "My Vault.kdbx").stdout).toEqual([
      ...setup,
      `bun [run] [tearleads] [restore-keepass] [${caller}/My Vault.kdbx] [--env] [development] [--key-stdin] [--trace]`,
    ]);
  });

  test("passes a --name value inline, so one starting with - stays a name", () => {
    const { code, stdout } = run("staging", "My Vault.kdbx", "--name", "-old");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toEndWith("[--trace] [--name=-old]");
  });

  test("uses a saved identity with --identity instead of --key-stdin", () => {
    const spaced = run(
      "staging",
      "My Vault.kdbx",
      "--identity",
      "Work Vault",
      "--name",
      "Vault",
    );
    expect(spaced.code).toBe(0);
    expect(spaced.stdout).toEqual([
      ...setup,
      `bun [run] [tearleads] [restore-keepass] [${caller}/My Vault.kdbx] [--env] [staging] [--identity=Work Vault] [--trace] [--name=Vault]`,
    ]);

    const inline = run("prod", "My Vault.kdbx", "--identity=abcdef123456");
    expect(inline.code).toBe(0);
    expect(inline.stdout.at(-1)).toBe(
      `bun [run] [tearleads] [restore-keepass] [${caller}/My Vault.kdbx] [--env] [production] [--identity=abcdef123456] [--trace]`,
    );
  });

  test.each([
    [["qa", "My Vault.kdbx"], "Usage: scripts/dev/restoreKeepass.sh"],
    [["staging"], "Usage: scripts/dev/restoreKeepass.sh"],
    [["staging", "missing.kdbx"], "Cannot read"],
    [["staging", "My Vault.kdbx", "--key-file"], "--key-file needs a value."],
    [["staging", "My Vault.kdbx", "--name"], "--name needs a value."],
    [["staging", "My Vault.kdbx", "--identity"], "--identity needs a value."],
    [
      ["staging", "My Vault.kdbx", "--identity", "   "],
      "--identity needs a value.",
    ],
    [["staging", "My Vault.kdbx", "--identity="], "--identity needs a value."],
    [
      ["staging", "My Vault.kdbx", "--identity", "a", "--identity", "b"],
      "Use --identity only once.",
    ],
    [["staging", "My Vault.kdbx", "--key-file", "nope.keyx"], "Cannot read"],
    [["staging", "My Vault.kdbx", "--key-file=nope.keyx"], "Cannot read"],
    [["staging", "My Vault.kdbx", "--env", "prod"], "--env does not apply"],
    [["staging", "My Vault.kdbx", "--env=prod"], "--env=prod does not apply"],
    [
      ["staging", "My Vault.kdbx", "--api-url", "http://127.0.0.1:1"],
      "--api-url does not apply",
    ],
    [
      ["staging", "My Vault.kdbx", "--key-stdin"],
      "--key-stdin does not apply: it is the default unless --identity is given.",
    ],
    [["staging", "My Vault.kdbx", "--nmae", "Vault"], "Unknown option --nmae"],
    [["staging", "My Vault.kdbx", "extra"], "Unknown option extra"],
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
    expect(stdout[0]).toStartWith("Usage: scripts/dev/restoreKeepass.sh");
  });
});
