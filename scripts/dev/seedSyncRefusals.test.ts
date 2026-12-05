import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createLauncherSandbox,
  type LauncherSandbox,
  launcherSetup as setup,
} from "./launcher.testUtils";

let sandbox: LauncherSandbox;

beforeAll(() => {
  sandbox = createLauncherSandbox(
    join(import.meta.dir, "seedSyncRefusals.sh"),
    "seed-sync-refusals-script-",
  );
});

afterAll(() => sandbox.close());

const seedRefusals = (
  env: string,
  output: string,
  auth = "[--key-stdin]",
  extra = "",
  acceptTerms = true,
) =>
  `bun [run] [tearleads] [seed-sync-refusals] [--env] [${env}] ${auth} [${output}]${acceptTerms ? " [--accept-terms]" : ""}${extra ? ` ${extra}` : ""} [--trace]`;

describe("seedSyncRefusals.sh", () => {
  test.each([
    ["dev", "development"],
    ["staging", "staging"],
    ["prod", "production"],
  ])(
    "seeds %s into the caller's working directory encrypted by default",
    (tier, env) => {
      const { code, stdout } = sandbox.run(tier);
      expect(code).toBe(0);
      expect(stdout).toEqual([...setup, seedRefusals(env, sandbox.caller)]);
    },
  );

  test("resolves relative and absolute output paths and forwards options", () => {
    const relative = sandbox.run(
      "dev",
      "refusals.tbu",
      "--identity",
      "Dev Account",
      "--force",
      "--skip-remote",
      "--no-password",
    );
    expect(relative).toMatchObject({
      code: 0,
      stdout: [
        ...setup,
        seedRefusals(
          "development",
          join(sandbox.caller, "refusals.tbu"),
          "[--identity=Dev Account]",
          "[--force] [--skip-remote] [--no-password]",
          false,
        ),
      ],
    });

    const stagingUnencrypted = sandbox.run(
      "staging",
      "/tmp/custom-refusals.tbu",
      "--identity=abcdef123456",
      "--no-password",
    );
    expect(stagingUnencrypted).toMatchObject({
      code: 0,
      stdout: [
        ...setup,
        seedRefusals(
          "staging",
          "/tmp/custom-refusals.tbu",
          "[--identity=abcdef123456]",
          "[--no-password]",
        ),
      ],
    });
  });

  test.each([
    [[], "Usage: scripts/dev/seedSyncRefusals.sh"],
    [["qa"], "Usage: scripts/dev/seedSyncRefusals.sh"],
    [["staging", "out.tbu", "extra"], "Unknown option extra"],
    [["staging", "--identity"], "--identity needs a value."],
    [["staging", "--identity", "   "], "--identity needs a value."],
    [["staging", "--identity="], "--identity needs a value."],
    [
      ["staging", "--identity", "a", "--identity", "b"],
      "Use --identity only once.",
    ],
    [["staging", "--env", "prod"], "--env does not apply"],
    [
      ["staging", "--api-url", "http://127.0.0.1:1"],
      "--api-url does not apply",
    ],
    [
      ["staging", "--key-stdin"],
      "--key-stdin does not apply: it is the default unless --identity is given.",
    ],
    [
      ["prod", "--no-password"],
      "--no-password is not allowed on prod; omit it to export an encrypted archive.",
    ],
    [["staging", "--bogus"], "Unknown option --bogus"],
  ])(
    "refuses %j before building or asking for the recovery key",
    (args, message) => {
      const { code, stderr, stdout } = sandbox.run(...args);
      expect(code).toBe(1);
      expect(stderr).toContain(message);
      expect(stdout).toEqual([""]);
    },
  );

  test("--help prints the usage", () => {
    const { code, stdout } = sandbox.run("--help");
    expect(code).toBe(0);
    expect(stdout[0]).toStartWith("Usage: scripts/dev/seedSyncRefusals.sh");
  });
});
