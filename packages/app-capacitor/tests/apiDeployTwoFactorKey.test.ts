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

test.each([
  [
    "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
    "TRANSPARENCY_LOG_SIGNING_CONFIG_RESET",
  ],
  ["TRANSPARENCY_ACTIVE_LOG_ID", "TRANSPARENCY_ACTIVE_LOG_ID_RESET"],
] as const)(
  "a Worker holding %s refuses omission unless %s=1",
  async (secretName, resetFlag) => {
    const workerSecret = `,{"name":"${secretName}"}`;
    const refused = await deployFixture({
      API_DEPLOY_TEST_WORKER_SECRETS: workerSecret,
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      `The staging Worker holds a ${secretName} that`,
    );
    expect(refused.calls).toEqual([]);

    const allowed = await deployFixture({
      API_DEPLOY_TEST_WORKER_SECRETS: workerSecret,
      [resetFlag]: "1",
    });
    expect(allowed.exitCode, allowed.stderr).toBe(0);
    expect(allowed.calls).toContain(`secret-delete|${secretName}|staging`);
    if (secretName === "TRANSPARENCY_ACTIVE_LOG_ID") {
      const checkIndex = allowed.calls.indexOf(
        "check-freeze-ready|fixture.pg.psdb.cloud|5432",
      );
      const secretBulkIndex = allowed.calls.indexOf("secret-bulk|staging");
      const deleteIndex = allowed.calls.indexOf(
        `secret-delete|${secretName}|staging`,
      );
      const freezeIndex = allowed.calls.indexOf(
        "freeze-transparency-log|fixture.pg.psdb.cloud|5432",
      );
      expect(checkIndex).toBeGreaterThanOrEqual(0);
      expect(secretBulkIndex).toBeGreaterThan(checkIndex);
      expect(deleteIndex).toBeGreaterThan(secretBulkIndex);
      expect(freezeIndex).toBeGreaterThan(deleteIndex);
    }
  },
);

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

function validActiveTransparencyEnv(logId: string) {
  const seed = Buffer.alloc(32, 0x33).toString("base64");
  const c2spSeed = Buffer.alloc(32, 0x34).toString("base64");
  const witnessPub = Buffer.alloc(32, 0x44).toString("base64");
  return {
    TRANSPARENCY_ACTIVE_LOG_ID: logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
      {
        c2spEd25519SeedBase64: c2spSeed,
        logId,
        mlDsa87SeedBase64: seed,
      },
    ]),
    TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
      {
        logId,
        maxColludingFaults: 0,
        requiredWitnesses: 1,
        witnesses: [
          {
            ed25519PublicKeyBase64: witnessPub,
            submissionUrl: "https://witness.example/v1",
            witnessId: "witness.example/v1",
          },
        ],
      },
    ]),
  };
}

test("TRANSPARENCY_ACTIVE_LOG_ID without matching witness config stops before migrations", async () => {
  const seed = Buffer.alloc(32, 0x33).toString("base64");
  const c2spSeed = Buffer.alloc(32, 0x34).toString("base64");
  const logId = "transparency.tearleads.com/v1/staging";
  const run = await deployFixture({
    TRANSPARENCY_ACTIVE_LOG_ID: logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
      { c2spEd25519SeedBase64: c2spSeed, logId, mlDsa87SeedBase64: seed },
    ]),
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("TRANSPARENCY_WITNESS_CONFIG_JSON");
  expect(run.calls).toEqual([]);
});

test("configured active transparency log runs provisioning after migrations and before secret sync", async () => {
  const logId = "transparency.tearleads.com/v1/staging";
  const run = await deployFixture(validActiveTransparencyEnv(logId));
  expect(run.exitCode, run.stderr).toBe(0);
  const migrateIndex = run.calls.findIndex((c) => c.startsWith("migrate|"));
  const ensureIndex = run.calls.indexOf(
    `ensure-transparency-log|fixture.pg.psdb.cloud|5432|${logId}`,
  );
  const secretIndex = run.calls.indexOf("secret-bulk|staging");
  const deployIndex = run.calls.findIndex((c) => c.startsWith("deploy|"));
  expect(migrateIndex).toBeGreaterThanOrEqual(0);
  expect(ensureIndex).toBeGreaterThan(migrateIndex);
  expect(secretIndex).toBeGreaterThan(ensureIndex);
  expect(deployIndex).toBeGreaterThan(secretIndex);
});

test("active transparency log provisioning failure stops before secret sync or publish", async () => {
  const logId = "transparency.tearleads.com/v1/staging";
  const run = await deployFixture({
    API_DEPLOY_TEST_TRANSPARENCY_LOG_FAIL: "1",
    ...validActiveTransparencyEnv(logId),
  });
  expect(run.exitCode).toBe(1);
  expect(run.calls).toContain(
    `ensure-transparency-log|fixture.pg.psdb.cloud|5432|${logId}`,
  );
  expect(run.calls).not.toContain("secret-bulk|staging");
  expect(run.calls.some((c) => c.startsWith("deploy|"))).toBe(false);
});

test("witness config without c2spEd25519SeedBase64 stops before migrations", async () => {
  const seed = Buffer.alloc(32, 0x33).toString("base64");
  const witnessPub = Buffer.alloc(32, 0x44).toString("base64");
  const logId = "transparency.tearleads.com/v1/staging";
  const run = await deployFixture({
    TRANSPARENCY_ACTIVE_LOG_ID: logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
      { logId, mlDsa87SeedBase64: seed },
    ]),
    TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
      {
        logId,
        maxColludingFaults: 0,
        requiredWitnesses: 1,
        witnesses: [
          {
            ed25519PublicKeyBase64: witnessPub,
            submissionUrl: "https://witness.example/v1",
            witnessId: "witness.example/v1",
          },
        ],
      },
    ]),
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("c2spEd25519SeedBase64");
  expect(run.calls).toEqual([]);
});

test.each([
  [
    "check-disabled failure stops before secret sync or publish",
    { API_DEPLOY_TEST_CHECK_DISABLED_FAIL: "1" },
  ],
  [
    "check-freeze-ready failure stops before secret sync or publish",
    {
      API_DEPLOY_TEST_TRANSPARENCY_LOG_FAIL: "1",
      TRANSPARENCY_ACTIVE_LOG_ID_RESET: "1",
    },
  ],
] as const)("%s", async (_label, extraEnv) => {
  const run = await deployFixture(extraEnv);
  expect(run.exitCode).toBe(1);
  expect(run.calls.some((c) => c.startsWith("migrate|"))).toBe(true);
  expect(run.calls).not.toContain("secret-bulk|staging");
  expect(run.calls.some((c) => c.startsWith("deploy|"))).toBe(false);
});
