import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
    join(import.meta.dir, "backup.sh"),
    "backup-script-",
  );
  caller = sandbox.caller;
});

afterAll(() => sandbox.close());

const run = (...args: string[]) => sandbox.run(...args);

describe("backup.sh", () => {
  test("exports with a one-time key by default and resolves relative output paths from caller cwd", () => {
    const { code, stdout } = run("staging", "My Backup.tbu", "--no-blobs");
    expect(code).toBe(0);
    expect(stdout).toEqual([
      ...setup,
      `bun [run] [tearleads] [backup] [${caller}/My Backup.tbu] [--env] [staging] [--key-stdin] [--trace] [--no-blobs]`,
    ]);
  });

  test("defaults output directory to caller cwd when output-file is omitted and maps each tier", () => {
    expect(run("prod").stdout).toEqual([
      ...setup,
      `bun [run] [tearleads] [backup] [${caller}] [--env] [production] [--key-stdin] [--trace]`,
    ]);
    expect(run("dev", "--no-password", "--ephemeral").stdout).toEqual([
      ...setup,
      `bun [run] [tearleads] [backup] [${caller}] [--env] [development] [--key-stdin] [--trace] [--no-password] [--ephemeral]`,
    ]);
  });

  test("uses a saved identity with --identity or --offline instead of --key-stdin", () => {
    const withIdentity = run(
      "staging",
      "out.tbu",
      "--identity",
      "Work Vault",
      "--force",
    );
    expect(withIdentity.code).toBe(0);
    expect(withIdentity.stdout.at(-1)).toBe(
      `bun [run] [tearleads] [backup] [${caller}/out.tbu] [--env] [staging] [--identity=Work Vault] [--trace] [--force]`,
    );

    const offline = run("prod", "--offline", "--no-password");
    expect(offline.code).toBe(0);
    expect(offline.stdout.at(-1)).toBe(
      `bun [run] [tearleads] [backup] [${caller}] [--env] [production] [--trace] [--offline] [--no-password]`,
    );
  });

  test("passes --org inline so values starting with - stay values", () => {
    const { code, stdout } = run("staging", "--org", "org-123");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toEndWith("[--trace] [--org=org-123]");
  });

  test.each([
    [[], "Usage: scripts/dev/backup.sh"],
    [["qa"], "Usage: scripts/dev/backup.sh"],
    [["staging", "--identity"], "--identity needs a value."],
    [["staging", "--identity", "   "], "--identity needs a value."],
    [["staging", "--identity="], "--identity needs a value."],
    [
      ["staging", "--identity", "a", "--identity", "b"],
      "Use --identity only once.",
    ],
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
    [["staging", "--env", "prod"], "--env does not apply"],
    [
      ["staging", "--api-url", "http://127.0.0.1:1"],
      "--api-url does not apply",
    ],
    [["staging", "--key-stdin"], "--key-stdin does not apply"],
    [["staging", "--bogus"], "Unknown option --bogus"],
    [["staging", "a.tbu", "b.tbu"], "Unknown option b.tbu"],
  ])("refuses %j before building or prompting", (args, message) => {
    const { code, stderr, stdout } = run(...args);
    expect(code).toBe(1);
    expect(stderr).toContain(message);
    expect(stdout).toEqual([""]);
  });

  test("--help prints the usage", () => {
    const { code, stdout } = run("--help");
    expect(code).toBe(0);
    expect(stdout[0]).toStartWith("Usage: scripts/dev/backup.sh");
  });
});
