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
    join(import.meta.dir, "seedFromContinuity.sh"),
    "seed-from-continuity-script-",
  );
});

afterAll(() => sandbox.close());

const seed = (env: string) =>
  `bun [run] [tearleads] [seed] [--env] [${env}] [--key-stdin] [--roster] [--accept-terms] [--trace]`;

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

  test.each([[[]], [["qa"]], [["staging", "extra"]]])(
    "refuses %j before building or asking for the recovery key",
    (args) => {
      const { code, stderr, stdout } = sandbox.run(...args);
      expect(code).toBe(1);
      expect(stderr).toStartWith(
        "Usage: scripts/dev/seedFromContinuity.sh <dev|staging|prod>",
      );
      expect(stdout).toEqual([""]);
    },
  );

  test("--help prints the usage", () => {
    const { code, stdout } = sandbox.run("--help");
    expect(code).toBe(0);
    expect(stdout[0]).toStartWith("Usage: scripts/dev/seedFromContinuity.sh");
  });
});
