import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fixture } from "./softReset.testUtils";

const generateWitnessEnvScript = join(
  import.meta.dir,
  "../../../packages/witness/scripts/generateWitnessEnv.ts",
);

function generateEnvSection(
  tier: "prod" | "staging",
  target: "witness-env" | "worker-env",
  logId: string,
  extraArgs: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const res = Bun.spawnSync(
    [
      process.execPath,
      generateWitnessEnvScript,
      "--tier",
      tier,
      "--domain",
      "example.test",
      "--log-id",
      logId,
      "--target",
      target,
      ...extraArgs,
    ],
    { env },
  );
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.toString());
  }
  return res.stdout.toString();
}

function generatePairedEnv(tier: "prod" | "staging", logId: string) {
  const res = Bun.spawnSync([
    process.execPath,
    generateWitnessEnvScript,
    "--tier",
    tier,
    "--domain",
    "example.test",
    "--log-id",
    logId,
    "--generate-log-seeds",
    "--target",
    "all",
  ]);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.toString());
  }
  const [witnessEnv, workerEnv] = res.stdout.toString().split("\n\n");
  if (!witnessEnv || !workerEnv) {
    throw new Error("Expected both witness-env and worker-env sections");
  }
  return { witnessEnv: `${witnessEnv}\n`, workerEnv };
}

test("soft-reset validates witness.env, dry-runs witness wrangler, and deploys witness before API", () => {
  const f = fixture("staging");
  try {
    const { witnessEnv, workerEnv } = generatePairedEnv(
      "staging",
      "transparency.example.test/v1/staging/r2",
    );
    mkdirSync(join(f.repo, ".secrets/staging"), { recursive: true });
    writeFileSync(join(f.repo, ".secrets/staging/witness.env"), witnessEnv);
    writeFileSync(join(f.root, "worker-staging.env"), workerEnv);

    const result = f.run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);

    const { record } = f.records();
    expect(record.status).toBe("succeeded");
    const stepLabels = record.steps.map(
      (step: { label: string }) => step.label,
    );
    const witnessIndex = stepLabels.indexOf("deploy-witness");
    const apiIndex = stepLabels.indexOf("deploy-api");
    expect(witnessIndex).toBeGreaterThan(-1);
    expect(apiIndex).toBeGreaterThan(witnessIndex);

    const calls = f.calls();
    expect(
      calls.some(
        (call) =>
          call[0] === "bun" && call[1] === "scripts/validateWitnessEnv.ts",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call[0] === "bunx" &&
          call.includes("--dry-run") &&
          call.some((arg) => arg.endsWith("/witness-readiness")),
      ),
    ).toBe(true);
    const deployWitnessCall = calls.findIndex(
      (call) => call[0] === "deployWitness.sh" && call[1] === "staging",
    );
    const deployApiCall = calls.findIndex(
      (call) => call[0] === "deployApi.sh" && call[1] === "staging",
    );
    expect(deployWitnessCall).toBeGreaterThan(-1);
    expect(deployApiCall).toBeGreaterThan(deployWitnessCall);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

function expectTransparencyPreflightFailure(
  f: ReturnType<typeof fixture>,
  expectedError: string,
): void {
  const result = f.run();
  expect(result.exitCode).toBe(1);
  const { dir, record } = f.records();
  const failed = record.steps.find(
    (step: { status: string }) => step.status === "failed",
  );
  expect(failed?.label).toBe("transparency-config");
  expect(record.steps.at(-1)?.label).toBe("release-lock");
  expect(f.calls().some((call) => call[0] === "deployApiMaintenance.sh")).toBe(
    false,
  );
  const errLogs = readdirSync(join(dir, "private"))
    .filter((name) => name.endsWith(".err"))
    .map((name) => readFileSync(join(dir, "private", name), "utf8"))
    .join("\n");
  expect(errLogs).toContain(expectedError);
}

test("soft-reset refuses malformed witness.env in local preflight before any cloud call", () => {
  const f = fixture("staging");
  try {
    mkdirSync(join(f.repo, ".secrets/staging"), { recursive: true });
    writeFileSync(
      join(f.repo, ".secrets/staging/witness.env"),
      "export WITNESS_SLOTS_JSON='not-json'\nexport WITNESS_ALLOWED_LOGS_JSON='[]'\n",
    );

    expectTransparencyPreflightFailure(
      f,
      "WITNESS_SLOTS_JSON must be valid JSON",
    );
    expect(
      existsSync(
        join(f.home, ".local/state/tearleads-soft-reset/staging.lock"),
      ),
    ).toBe(false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

test("soft-reset refuses witness.env whose allowed logs omit TRANSPARENCY_ACTIVE_LOG_ID", () => {
  const f = fixture("prod");
  try {
    const stale = generatePairedEnv(
      "prod",
      "transparency.example.test/v1/prod",
    );
    const fresh = generatePairedEnv(
      "prod",
      "transparency.example.test/v1/prod/r2",
    );
    mkdirSync(join(f.repo, ".secrets/prod"), { recursive: true });
    writeFileSync(join(f.repo, ".secrets/prod/witness.env"), stale.witnessEnv);
    writeFileSync(join(f.root, "worker-prod.env"), fresh.workerEnv);

    expectTransparencyPreflightFailure(
      f,
      "WITNESS_ALLOWED_LOGS_JSON is missing active",
    );

    // Sanity check: regenerating witness-env for the fresh logId produces valid output.
    const freshSigningLine = fresh.workerEnv
      .split("\n")
      .find((line) =>
        line.startsWith("export TRANSPARENCY_LOG_SIGNING_CONFIG_JSON="),
      );
    const signingJson = freshSigningLine?.slice(
      "export TRANSPARENCY_LOG_SIGNING_CONFIG_JSON='".length,
      -1,
    );
    const regenerated = generateEnvSection(
      "prod",
      "witness-env",
      "transparency.example.test/v1/prod/r2",
      [],
      {
        ...process.env,
        TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: signingJson,
      },
    );
    expect(regenerated).toContain("transparency.example.test/v1/prod/r2");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);
