import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  expectLastStep,
  hasCalledScript,
  type SoftResetFixture,
  softResetLockPath,
  withSoftResetFixture,
  writeGitWrapper,
  writeRootFile,
} from "./softReset.testUtils";

function runBoth(f: SoftResetFixture) {
  return Bun.spawnSync(
    [
      process.execPath,
      join(f.repo, "scripts/deploy/softReset/softReset.ts"),
      "both",
      "--apply",
      "--confirm",
      "RESET staging AND prod APPLICATION DATA",
    ],
    { cwd: f.repo, env: f.env },
  );
}

test("invalid branch_id charset is rejected without printing provider output, and transient maintenance static blip recovers", () => {
  withSoftResetFixture((badBranch) => {
    writeRootFile(badBranch, "invalid-branch-id");
    const result = badBranch.run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Resource identity mismatch.");
    expect(result.stdout.toString() + result.stderr.toString()).not.toContain(
      "SECRET_CANARY",
    );
  });

  withSoftResetFixture((blip) => {
    writeRootFile(blip, "transient-maintenance-app-blip");
    const result = blip.run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(existsSync(join(blip.root, "transient-blip-seen"))).toBe(true);
  });
}, 35_000);

test.each([
  [
    "maintenance-not-serving",
    "API maintenance response is not active or hostname did not resolve (https://api.example.test/ returned HTTP 200, x-tearleads-maintenance=missing).",
  ],
  [
    "maintenance-missing-header",
    "API maintenance response is not active or hostname did not resolve (https://api.example.test/ returned HTTP 503, x-tearleads-maintenance=missing).",
  ],
  [
    "maintenance-wrong-status",
    "API maintenance response is not active or hostname did not resolve (https://api.example.test/ returned HTTP 200, x-tearleads-maintenance=reset).",
  ],
  ["maintenance-nxdomain", "curl failed; exit code 6"],
  [
    "maintenance-app-down",
    "Public health check did not return HTTP 200 (https://app.example.test/ returned HTTP 502).",
  ],
])(
  "post-drain %s aborts at recheck-identities before dropping database objects",
  (fault, message) => {
    withSoftResetFixture((f) => {
      writeRootFile(f, fault);
      const result = f.run();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(message);
      expectLastStep(f, "recheck-identities", "failed");
      expect(hasCalledScript(f, "drop-postgres-owned.sh")).toBe(false);
      expect(existsSync(softResetLockPath(f))).toBe(true);
    });
  },
  35_000,
);

test("both mode enforces prod lock, prod credentials, pinned SHA across tiers, and staging-before-prod ordering", () => {
  // 1. Pre-existing prod.lock blocks both and audit before staging starts.
  withSoftResetFixture((locked) => {
    mkdirSync(softResetLockPath(locked), { recursive: true, mode: 0o700 });
    const auditBlocked = Bun.spawnSync(
      [
        process.execPath,
        join(locked.repo, "scripts/deploy/softReset/softReset.ts"),
        "--audit",
      ],
      { cwd: locked.repo, env: locked.env },
    );
    expect(auditBlocked.exitCode).toBe(1);
    expect(auditBlocked.stderr.toString()).toContain("Reset lock exists");

    const applyBlocked = runBoth(locked);
    expect(applyBlocked.exitCode).toBe(1);
    expect(applyBlocked.stderr.toString()).toContain("prod.lock");
    expect(existsSync(join(locked.root, "calls.jsonl"))).toBe(false);
  });

  // 2. Missing prod secrets fail staging's credentials step before any cloud call.
  withSoftResetFixture((missingProd) => {
    writeRootFile(missingProd, "multi-tier");
    writeRootFile(missingProd, "missing-prod-secrets");
    const result = runBoth(missingProd);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("rerun the command");
    expect(missingProd.calls().every((call) => call[0] === "bun")).toBe(true);
    expect(existsSync(softResetLockPath(missingProd, "staging"))).toBe(false);
  });

  const runBothFault = (
    faultFile: string,
    failedLabel: string,
    verify: (
      f: SoftResetFixture,
      steps: readonly { readonly label: string; readonly status: string }[],
    ) => void,
  ) => {
    withSoftResetFixture((f) => {
      writeRootFile(f, "multi-tier");
      writeRootFile(f, faultFile);
      expect(runBoth(f).exitCode).toBe(1);
      const { record } = f.records();
      expect(
        record.steps.find((s: { status: string }) => s.status === "failed"),
      ).toMatchObject({ label: failedLabel, status: "failed" });
      verify(f, record.steps);
    });
  };

  // 2b. Missing prod transparency signing fails staging's transparency-config
  // step (releasing lock) before any staging cloud phase.
  runBothFault(
    "missing-prod-transparency-signing",
    "transparency-config",
    (f, steps) => {
      expect(steps.at(-1)).toMatchObject({
        label: "release-lock",
        status: "succeeded",
      });
      expect(f.calls().every((call) => call[0] === "bun")).toBe(true);
    },
  );

  // 2c. Sibling prod held Worker secret blocks both during staging's
  // api-readiness step before any staging teardown or prod Terraform call.
  runBothFault("prod-held-transparency-active-log", "api-readiness", (f) => {
    expect(
      f
        .calls()
        .some(
          (call) =>
            call[0] === "deployApiMaintenance.sh" ||
            call[0] === "drop-postgres-owned.sh" ||
            (call[0]?.startsWith("run-") && call[1] === "prod"),
        ),
    ).toBe(false);
  });

  // 3. Moving HEAD after staging completes causes prod to refuse in credentials and advise rerunning prod only.
  withSoftResetFixture((movedHead) => {
    writeRootFile(movedHead, "multi-tier");
    writeGitWrapper(
      movedHead,
      "git-advance.ts",
      `import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const stateDir = ${JSON.stringify(join(movedHead.home, ".local/state/tearleads-soft-reset"))};
const advanced = ${JSON.stringify(join(movedHead.root, "head-advanced"))};
if (
  args.at(-1) === "HEAD" &&
  !existsSync(advanced) &&
  existsSync(stateDir) &&
  readdirSync(stateDir).some((n) => n.startsWith("run-") && existsSync(join(stateDir, n, "summary.json")))
) {
  writeFileSync(advanced, "");
  writeFileSync(${JSON.stringify(join(movedHead.repo, "packages/website/package.json"))}, '{"moved":true}\\n');
  Bun.spawnSync(["/usr/bin/git", "add", "."], { cwd: ${JSON.stringify(movedHead.repo)} });
  Bun.spawnSync(["/usr/bin/git", "-c", "user.name=Fixture", "-c", "user.email=f@example.test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "moved"], { cwd: ${JSON.stringify(movedHead.repo)} });
}`,
    );
    const result = runBoth(movedHead);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("pinned commit");
    expect(result.stderr.toString()).toContain("rerun prod only");
    expect(
      movedHead
        .calls()
        .some(
          (call) => call[0] === "deployApiMaintenance.sh" && call[1] === "prod",
        ),
    ).toBe(false);
    expect(existsSync(softResetLockPath(movedHead))).toBe(false);
  });

  // 4. Happy-path both completes staging before prod, and staging failure stops before prod.
  withSoftResetFixture((ok) => {
    writeRootFile(ok, "multi-tier");
    const result = runBoth(ok);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const deploys = ok
      .calls()
      .filter(
        (call) =>
          call[0] === "deployApiMaintenance.sh" ||
          call[0] === "deployWebsite.sh",
      );
    expect(deploys).toEqual([
      ["deployApiMaintenance.sh", "staging"],
      ["deployWebsite.sh", "staging", "--skip-terraform"],
      ["deployApiMaintenance.sh", "prod"],
      ["deployWebsite.sh", "prod", "--skip-terraform"],
    ]);
  });

  withSoftResetFixture((failed) => {
    writeRootFile(failed, "multi-tier");
    writeRootFile(failed, "fail-staging-deploy-api");
    const result = runBoth(failed);
    expect(result.exitCode).toBe(1);
    expect(
      failed
        .calls()
        .some(
          (call) => call[0] === "deployApiMaintenance.sh" && call[1] === "prod",
        ),
    ).toBe(false);
  });
}, 60_000);

test("both mode releases prod.lock when prod fails a local pre-cloud build after staging completes", () => {
  withSoftResetFixture((f) => {
    writeRootFile(f, "multi-tier");
    writeRootFile(f, "fail-after-staging-website");
    const result = runBoth(f);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      "Stopped at website-readiness, before any cloud call, so no prod cloud resource changed.",
    );
    expect(result.stderr.toString()).toContain("rerun prod only");
    expect(
      f
        .calls()
        .some(
          (call) =>
            (call[0]?.startsWith("run-") ||
              call[0] === "deployApiMaintenance.sh") &&
            call[1] === "prod",
        ),
    ).toBe(false);
    expect(existsSync(softResetLockPath(f))).toBe(false);
  });
}, 30_000);
