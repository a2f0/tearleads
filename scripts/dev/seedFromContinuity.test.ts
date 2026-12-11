import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createLauncherSandbox,
  type LauncherSandbox,
  continuitySeedSetup as setup,
} from "./launcher.testUtils";

let sandbox: LauncherSandbox;

beforeAll(() => {
  sandbox = createLauncherSandbox(
    join(import.meta.dir, "seedFromContinuity.sh"),
    "seed-from-continuity-script-",
  );
});

afterAll(() => sandbox.close());

const seed = (env: string, auth = "[--key-stdin]") =>
  `bun [run] [tearleads] [seed] [--env] [${env}] ${auth} [--roster] [--accept-terms] [--trace]`;

describe("seedFromContinuity.sh", () => {
  test.each([
    ["dev", "development"],
    ["staging", "staging"],
    ["prod", "production"],
  ])("seeds %s with a one-time key, its roster, and tracing", (tier, env) => {
    const { code, stdout } = sandbox.run(tier);
    expect(code).toBe(0);
    expect(stdout).toEqual([...setup, seed(env)]);
  });

  test("seeds with --identity instead of --key-stdin when requested", () => {
    expect(sandbox.run("staging", "--identity", "Work Account")).toMatchObject({
      code: 0,
      stdout: [...setup, seed("staging", "[--identity=Work Account]")],
    });
    expect(sandbox.run("prod", "--identity=abcdef123456")).toMatchObject({
      code: 0,
      stdout: [...setup, seed("production", "[--identity=abcdef123456]")],
    });
  });

  test.each([
    [[], "Usage: scripts/dev/seedFromContinuity.sh"],
    [["qa"], "Usage: scripts/dev/seedFromContinuity.sh"],
    [["staging", "extra"], "Unknown option extra"],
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
    expect(stdout[0]).toStartWith("Usage: scripts/dev/seedFromContinuity.sh");
  });
});
