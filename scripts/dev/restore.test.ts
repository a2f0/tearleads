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
    join(import.meta.dir, "restore.sh"),
    "restore-script-",
  );
  caller = sandbox.caller;
  writeFileSync(join(caller, "My Backup.tbu"), "placeholder");
});

afterAll(() => sandbox.close());

const run = (...args: string[]) => sandbox.run(...args);

describe("restore.sh", () => {
  test("restores a relative backup path into the chosen tier with --trace", () => {
    const { code, stdout } = run("staging", "My Backup.tbu", "--force");
    expect(code).toBe(0);
    expect(stdout).toEqual([
      ...setup,
      `bun [run] [tearleads] [restore] [${caller}/My Backup.tbu] [--env] [staging] [--trace] [--force]`,
    ]);
  });

  test("supports --identity, --inspect, absolute paths, and tier mapping", () => {
    const withIdentity = run(
      "prod",
      join(caller, "My Backup.tbu"),
      "--identity",
      "Work Vault",
    );
    expect(withIdentity.code).toBe(0);
    expect(withIdentity.stdout.at(-1)).toBe(
      `bun [run] [tearleads] [restore] [${caller}/My Backup.tbu] [--env] [production] [--identity=Work Vault] [--trace]`,
    );

    const inspect = run("dev", "My Backup.tbu", "--inspect");
    expect(inspect.code).toBe(0);
    expect(inspect.stdout.at(-1)).toBe(
      `bun [run] [tearleads] [restore] [${caller}/My Backup.tbu] [--env] [development] [--trace] [--inspect]`,
    );

    const help = run("prod", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout.join("\n")).toContain("Usage: scripts/dev/restore.sh");
  });

  test.each([
    [["qa", "My Backup.tbu"], "Usage: scripts/dev/restore.sh"],
    [["staging"], "Usage: scripts/dev/restore.sh"],
    [["staging", "missing.tbu"], "Cannot read"],
    [["staging", "My Backup.tbu", "--identity"], "--identity needs a value."],
    [
      ["staging", "My Backup.tbu", "--identity", "   "],
      "--identity needs a value.",
    ],
    [
      ["staging", "My Backup.tbu", "--identity", "a", "--identity", "b"],
      "Use --identity only once.",
    ],
    [
      ["staging", "My Backup.tbu", "--inspect", "--force"],
      "--inspect cannot be combined with --force.",
    ],
    [
      ["staging", "My Backup.tbu", "--inspect", "--identity", "work"],
      "--inspect cannot be combined with --identity.",
    ],
    [["staging", "My Backup.tbu", "--env", "prod"], "--env does not apply"],
    [
      ["staging", "My Backup.tbu", "--api-url", "http://127.0.0.1:1"],
      "--api-url does not apply",
    ],
    [["staging", "My Backup.tbu", "--key-stdin"], "--key-stdin does not apply"],
    [["staging", "My Backup.tbu", "--ephemeral"], "--ephemeral does not apply"],
    [["staging", "My Backup.tbu", "--bogus"], "Unknown option --bogus"],
    [["staging", "My Backup.tbu", "extra"], "Unknown option extra"],
  ])("refuses %j before building", (args, message) => {
    const { code, stderr, stdout } = run(...args);
    expect(code).toBe(1);
    expect(stderr).toContain(message);
    expect(stdout).toEqual([""]);
  });

  test("--help prints the usage", () => {
    const { code, stdout } = run("--help");
    expect(code).toBe(0);
    expect(stdout[0]).toStartWith("Usage: scripts/dev/restore.sh");
  });
});
