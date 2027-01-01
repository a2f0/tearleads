import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  expectLastStep,
  hasCalledScript,
  runFaultFixture,
  softResetLockPath,
  withSoftResetFixture,
  writeRootFile,
} from "./softReset.testUtils";

// Each end-to-end fixture starts hundreds of short real processes; 30 seconds
// bounds the entire reset, rather than applying Bun's unit-test 5s default.
test("first command failure retains failed-step/total timings and blocks a fresh run", () => {
  withSoftResetFixture((f) => {
    writeRootFile(f, "fail", "drop-postgres-owned.sh");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    const { dir, record } = f.records();
    expect(record.status).toBe("failed");
    expect(
      JSON.parse(readFileSync(join(dir, "identities-before.json"), "utf8"))
        .database.branch_id,
    ).toBe("old-branch");
    expect(record.steps.at(-1)).toMatchObject({
      label: "drop-owned",
      status: "failed",
    });
    expect(record.steps.at(-1).elapsedMs).toBeGreaterThan(0);
    expect(record.elapsedMs).toBeGreaterThan(0);
    expect(result.stdout.toString()).toContain("total\tfailed");
    const stderr = result.stderr.toString();
    expect(stderr).toContain("No rollback");
    expect(stderr).toContain("exit code 9");
    expect(stderr).toContain("drop-postgres-owned.sh prod");
    expect(stderr).toContain("/private/command-");
    expect(stderr).not.toContain("SECRET_CANARY");
    expect(existsSync(join(dir, "private/postgres-delete.tfplan"))).toBe(true);
    const calls = f.calls();
    expect(calls.some((call) => call[2] === "apply")).toBe(false);
    const repeated = f.run();
    expect(repeated.exitCode).toBe(1);
    expect(repeated.stderr.toString()).toContain("lock exists");
    expect(f.calls()).toEqual(calls);
  });
}, 30_000);

test("foreign override or cross-clone lock is not removed or reused", () => {
  for (const kind of ["override", "lock"]) {
    withSoftResetFixture((f) => {
      const target =
        kind === "override"
          ? join(
              f.repo,
              "terraform/stacks/prod/storage/greenfield_reset_override.tf",
            )
          : join(softResetLockPath(f), "owner.json");
      mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(target, "foreign owner");
      const result = f.run();
      expect(result.exitCode).toBe(1);
      expect(readFileSync(target, "utf8")).toBe("foreign owner");
      expect(existsSync(join(f.root, "calls.jsonl"))).toBe(false);
    });
  }
}, 30_000);

test("unexpected resource identities and destroy-plan scope stop before maintenance", () => {
  for (const fault of [
    "wrong-database",
    "wrong-account",
    "bad-plan",
    "drift",
  ]) {
    withSoftResetFixture((f) => {
      writeRootFile(f, fault);
      const result = f.run();
      expect(result.exitCode).toBe(1);
      expect(
        f
          .calls()
          .some(
            (call) =>
              call[0] === "deployApiMaintenance.sh" || call[2] === "apply",
          ),
      ).toBe(false);
      expect(
        existsSync(
          join(f.repo, "terraform/stacks/prod/postgres/soft_reset_override.tf"),
        ),
      ).toBe(false);
      expect(f.records().record.status).toBe("failed");
    });
  }
}, 30_000);

test("plan bytes cannot change while Terraform renders the inspected JSON", () => {
  runFaultFixture("change-plan-during-show", {}, (f) => {
    expect(
      f
        .calls()
        .some(
          (call) =>
            call[0] === "deployApiMaintenance.sh" || call[2] === "apply",
        ),
    ).toBe(false);
  });
}, 30_000);

const EXPECTED_PREFLIGHT_DIAGNOSTICS: Readonly<Record<string, string>> = {
  "held-transparency-active-log": "Worker holds a TRANSPARENCY_ACTIVE_LOG_ID",
  "held-transparency-signing-config":
    "Worker holds a TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
  "held-two-factor-key": "Worker holds a TWO_FACTOR_SECRET_KEY",
  "missing-transparency-signing":
    "has no matching entry in TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
};

test.each([
  [
    "missing-transparency-signing",
    "transparency-config",
    "deployApiMaintenance.sh",
  ],
  ["held-two-factor-key", "api-readiness", "deployApiMaintenance.sh"],
  [
    "held-transparency-signing-config",
    "api-readiness",
    "deployApiMaintenance.sh",
  ],
  ["held-transparency-active-log", "api-readiness", "deployApiMaintenance.sh"],
  ["reused-transparency-log", "data-access", "deployApiMaintenance.sh"],
  ["old-relations", "verify-dropped", "empty-r2-bucket.sh"],
  ["old-blobs", "empty-blobs", "deployApi.sh"],
  ["old-branch", "verify-fresh", "deployApi.sh"],
  ["wrong-migration-hash", "verify-schema", "deployAppWeb.sh"],
  ["wrong-migration-time", "verify-schema", "deployAppWeb.sh"],
  ["missing-migration", "verify-schema", "deployAppWeb.sh"],
  ["wrong-schema", "verify-schema", "deployAppWeb.sh"],
  ["non-empty-data", "verify-schema", "deployAppWeb.sh"],
  ["duplicate-row-count", "verify-schema", "deployAppWeb.sh"],
])(
  "failed data verification %s stops at %s",
  (fault, label, forbidden) => {
    withSoftResetFixture((f) => {
      writeRootFile(f, fault);
      const result = f.run();
      expect(result.exitCode).toBe(1);
      const { dir, record } = f.records();
      const failedStep = record.steps.find(
        (step: { status: string }) => step.status === "failed",
      );
      expect(failedStep).toMatchObject({ label, status: "failed" });
      const expectedDiagnostic = EXPECTED_PREFLIGHT_DIAGNOSTICS[fault];
      if (expectedDiagnostic !== undefined) {
        const privateDir = join(dir, "private");
        const errLogs = readdirSync(privateDir)
          .filter((name) => name.endsWith(".err"))
          .map((name) => readFileSync(join(privateDir, name), "utf8"))
          .join("\n");
        expect(errLogs).toContain(expectedDiagnostic);
      }
      if (fault === "missing-transparency-signing") {
        expectLastStep(f, "release-lock", "succeeded");
        expect(existsSync(softResetLockPath(f))).toBe(false);
      } else {
        expectLastStep(f, label, "failed");
      }
      expect(hasCalledScript(f, forbidden)).toBe(false);
    });
  },
  30_000,
);

test("explicit *_RESET=1 flags pass through ResetRun to clear held Worker secret guards", () => {
  withSoftResetFixture((f) => {
    for (const marker of [
      "held-two-factor-key",
      "held-transparency-signing-config",
      "held-transparency-active-log",
    ])
      writeRootFile(f, marker);
    const result = Bun.spawnSync(f.command, {
      cwd: f.repo,
      env: {
        ...f.env,
        TRANSPARENCY_ACTIVE_LOG_ID_RESET: "1",
        TRANSPARENCY_LOG_SIGNING_CONFIG_RESET: "1",
        TWO_FACTOR_SECRET_KEY_RESET: "1",
      },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(f.records().record.status).toBe("succeeded");
  });
}, 30_000);

test("unusable direct database access fails before maintenance", () => {
  runFaultFixture(
    "fail",
    { content: "psql", failedLabel: "data-access" },
    (f) => {
      expect(hasCalledScript(f, "deployApiMaintenance.sh")).toBe(false);
    },
  );
}, 30_000);

test("changed inventory after maintenance stops before drop-owned", () => {
  runFaultFixture(
    "changed-maintenance-inventory",
    {
      failedLabel: "recheck-identities",
      stderrContains: "Live identities or credentials changed",
    },
    (f) => {
      expect(existsSync(join(f.root, "maintenance-complete"))).toBe(true);
      expect(hasCalledScript(f, "drop-postgres-owned.sh")).toBe(false);
      expect(f.calls().some((call) => call[2] === "apply")).toBe(false);
    },
  );
}, 30_000);

test("changed blob credentials immediately before empty-blobs block deletion", () => {
  runFaultFixture(
    "changed-blob-credentials",
    {
      failedLabel: "empty-blobs",
      stderrContains: "Blob credentials/identity changed",
    },
    (f) => {
      expect(existsSync(join(f.root, "postgres-destroyed"))).toBe(true);
      expect(hasCalledScript(f, "empty-r2-bucket.sh")).toBe(false);
      expect(existsSync(join(f.root, "storage-destroyed"))).toBe(false);
    },
  );
}, 30_000);

test("changed inventory at verify-public refuses success and retains recovery state", () => {
  runFaultFixture(
    "changed-public-inventory",
    {
      failedLabel: "verify-public",
      stderrContains: "Live identities or credentials changed",
    },
    (f) => {
      expect(existsSync(join(f.root, "website-deployed"))).toBe(true);
      expect(f.calls().filter((call) => call[0] === "curl")).toHaveLength(8);
      expect(existsSync(join(f.records().dir, "private"))).toBe(true);
      expect(existsSync(join(f.records().dir, "summary.json"))).toBe(false);
      expect(existsSync(softResetLockPath(f))).toBe(true);
    },
  );
}, 30_000);

test("migration output must bind to the inspected role before downtime", () => {
  runFaultFixture(
    "unbound-migration",
    {
      failedLabel: "drift-postgres",
      stderrContains: "not bound to the inspected role",
    },
    (f) => {
      expect(hasCalledScript(f, "deployApiMaintenance.sh")).toBe(false);
      expect(f.calls().some((call) => call[2] === "apply")).toBe(false);
    },
  );
}, 30_000);

test("Terraform unknown identity must not excuse a known wrong create target", () => {
  runFaultFixture("wrong-create", { failedLabel: "create-postgres" }, (f) => {
    expect(
      f
        .calls()
        .filter(
          (call) => call[0] === "run-postgres-stack.sh" && call[2] === "apply",
        ),
    ).toHaveLength(1);
  });
}, 30_000);

test("post-deploy cron ticks in job_runs do not fail verify-schema", () => {
  withSoftResetFixture((f) => {
    writeRootFile(f, "cron-job-run");
    const result = f.run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const { dir, record } = f.records();
    expect(record.status).toBe("succeeded");
    expect(
      JSON.parse(readFileSync(join(dir, "schema.json"), "utf8")),
    ).toMatchObject({
      applicationDataEmpty: true,
      cronTableRows: { job_runs: 2 },
    });
    expect(hasCalledScript(f, "deployAppWeb.sh")).toBe(true);
    expect(hasCalledScript(f, "deployWebsite.sh")).toBe(true);
  });
}, 30_000);
