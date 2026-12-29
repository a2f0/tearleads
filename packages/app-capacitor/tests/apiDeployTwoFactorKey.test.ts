import { expect, test } from "bun:test";
import { deployFixture } from "./apiDeploy.testUtils";

const heldKey = ',{"name":"TWO_FACTOR_SECRET_KEY"}';

test("a Worker holding the two-factor key refuses a new one before migrations", async () => {
  const run = await deployFixture(
    { API_DEPLOY_TEST_WORKER_SECRETS: heldKey },
    { generateCursorKey: true },
  );
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain(
    "The staging Worker holds a TWO_FACTOR_SECRET_KEY that",
  );
  expect(run.workerEnv).not.toContain("TWO_FACTOR_SECRET_KEY");
  expect(run.calls).toEqual([]);
});

test("a Worker that cannot be asked refuses a new two-factor key", async () => {
  const run = await deployFixture(
    { API_DEPLOY_TEST_WORKER_SECRETS: "fail" },
    { generateCursorKey: true },
  );
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain(
    "Could not list the staging Worker's secrets to confirm it holds no TWO_FACTOR_SECRET_KEY",
  );
  expect(run.workerEnv).not.toContain("TWO_FACTOR_SECRET_KEY");
});

test("an explicit reset replaces the key a Worker holds", async () => {
  const run = await deployFixture(
    {
      API_DEPLOY_TEST_WORKER_SECRETS: heldKey,
      TWO_FACTOR_SECRET_KEY_RESET: "1",
    },
    { generateCursorKey: true },
  );
  expect(run.exitCode, run.stderr).toBe(0);
  const [, key] =
    run.workerEnv?.match(/^export TWO_FACTOR_SECRET_KEY=(\w{64})$/m) ?? [];
  expect(key).toHaveLength(64);
  expect(run.secrets).toHaveProperty("TWO_FACTOR_SECRET_KEY", key);
});

const heldTransparencyKey = ',{"name":"TRANSPARENCY_LOG_SIGNING_CONFIG_JSON"}';

test("a Worker holding transparency signing seeds refuses a deploy missing them", async () => {
  const run = await deployFixture({
    API_DEPLOY_TEST_WORKER_SECRETS: heldTransparencyKey,
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain(
    "The staging Worker holds a TRANSPARENCY_LOG_SIGNING_CONFIG_JSON that",
  );
  expect(run.calls).toEqual([]);
});

test("an explicit transparency signing reset allows dropping held signing seeds", async () => {
  const run = await deployFixture({
    API_DEPLOY_TEST_WORKER_SECRETS: heldTransparencyKey,
    TRANSPARENCY_LOG_SIGNING_CONFIG_RESET: "1",
  });
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls).toContain(
    "secret-delete|TRANSPARENCY_LOG_SIGNING_CONFIG_JSON|staging",
  );
});

test("TWO_FACTOR_SECRET_KEY_RESET alone still refuses to drop Worker-held transparency signing seeds", async () => {
  const run = await deployFixture(
    {
      API_DEPLOY_TEST_WORKER_SECRETS: `${heldKey}${heldTransparencyKey}`,
      TWO_FACTOR_SECRET_KEY_RESET: "1",
    },
    { generateCursorKey: true },
  );
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain(
    "The staging Worker holds a TRANSPARENCY_LOG_SIGNING_CONFIG_JSON that",
  );
  expect(run.calls).toEqual([]);
});

test("a Worker that cannot be asked refuses a deploy omitting transparency signing seeds", async () => {
  const run = await deployFixture({
    API_DEPLOY_TEST_WORKER_SECRETS: "fail",
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain(
    "Could not list the staging Worker's secrets to confirm it holds no TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
  );
  expect(run.calls).toEqual([]);
});

test("malformed transparency signing config stops the deploy before migrations", async () => {
  const run = await deployFixture({
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: "[{logId:unquoted-bash-json}]",
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("TRANSPARENCY_LOG_SIGNING_CONFIG_JSON");
  expect(run.calls).toEqual([]);
});

test("TRANSPARENCY_ACTIVE_LOG_ID without matching signing config stops before migrations", async () => {
  const seed = Buffer.alloc(32, 0x33).toString("base64");
  const run = await deployFixture({
    TRANSPARENCY_ACTIVE_LOG_ID: "transparency.tearleads.com/v1/staging",
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
      {
        logId: "transparency.tearleads.com/v1/other",
        mlDsa87SeedBase64: seed,
      },
    ]),
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("TRANSPARENCY_ACTIVE_LOG_ID");
  expect(run.calls).toEqual([]);
});
