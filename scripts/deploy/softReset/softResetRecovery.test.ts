import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  expectLastStep,
  hasCalledScript,
  runFaultFixture,
  type SoftResetFixture,
  softResetLockPath,
  withSoftResetFixture,
  writeRootFile,
} from "./softReset.testUtils";
import { alive, waitFor, withSpawnedReset } from "./softResetCancel.testUtils";

function hasCloudCall(calls: string[][]) {
  return calls.some((call) =>
    /^(run-.*-stack\.sh|curl|psql|aws|deployApiMaintenance\.sh|drop-postgres-owned\.sh|empty-r2-bucket\.sh|deployApi\.sh|verifyApi\.sh|deployAppWeb\.sh|deployWebsite\.sh)$/.test(
      call[0] ?? "",
    ),
  );
}

function expectStoppedBeforeCloudAndReleasedLock(
  stderr: string,
  step: string,
  lock: string,
) {
  expect(stderr).toContain(`Stopped at ${step}, before any cloud call`);
  expect(stderr).toContain(`Released lock: ${lock}`);
  expect(stderr).not.toContain("do not rerun");
  expect(stderr).not.toContain("SECRET_CANARY");
}

function expectRerunSucceedsAndReleasesLock(
  f: SoftResetFixture,
  lock: string,
  clearedPath: string,
) {
  rmSync(clearedPath);
  const rerun = f.run();
  expect(rerun.exitCode, rerun.stderr.toString()).toBe(0);
  expect(existsSync(lock)).toBe(false);
}

async function expectTerminatedWithinBudget(
  child: ReturnType<typeof Bun.spawn>,
  expectedExitCode: number,
  timeoutMessage: string,
) {
  expect(
    await Promise.race([
      child.exited,
      Bun.sleep(3000).then(() => {
        throw new Error(timeoutMessage);
      }),
    ]),
  ).toBe(expectedExitCode);
}

test("screenshot/build readiness failure explains recovery before cloud calls and releases the lock", () => {
  withSoftResetFixture((f) => {
    const lock = softResetLockPath(f);
    writeRootFile(f, "fail-website");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    const stderr = result.stderr.toString();
    expect(stderr).toContain("capture-artifacts");
    expect(stderr).toContain("exit code 7");
    expect(stderr).toContain("softResetPreflight.sh prod website");
    expect(stderr).toContain("/private/command-");
    expectStoppedBeforeCloudAndReleasedLock(stderr, "website-readiness", lock);
    expect(
      f
        .records()
        .record.steps.map((step: { label: string; status: string }) => [
          step.label,
          step.status,
        ]),
    ).toEqual([
      ["credentials", "succeeded"],
      ["install-dependencies", "succeeded"],
      ["transparency-config", "succeeded"],
      ["runtime-build", "succeeded"],
      ["devkit-config", "succeeded"],
      ["website-readiness", "failed"],
      ["release-lock", "succeeded"],
    ]);
    expect(hasCloudCall(f.calls())).toBe(false);
    expect(existsSync(lock)).toBe(false);
    expectRerunSucceedsAndReleasesLock(f, lock, join(f.root, "fail-website"));
  });
}, 30_000);

// Pre-cloud local failures release the lock so a fixed rerun proceeds cleanly.
const preCloudFailures = [
  {
    cause: "missing secrets",
    step: "credentials",
    file: (f: SoftResetFixture) => join(f.root, "missing-secrets"),
    expectNoCallsFile: true,
  },
  {
    cause: "an uncommitted file",
    step: "credentials",
    file: (f: SoftResetFixture) => join(f.repo, "uncommitted.txt"),
    expectNoCallsFile: true,
  },
  {
    cause: "a frozen install failure",
    step: "install-dependencies",
    file: (f: SoftResetFixture) => join(f.root, "fail-install"),
    expectNoCallsFile: false,
  },
  {
    cause: "a runtime build failure",
    step: "runtime-build",
    file: (f: SoftResetFixture) => join(f.root, "fail-runtime-build"),
    expectNoCallsFile: false,
  },
  {
    cause: "a devkit config failure",
    step: "devkit-config",
    file: (f: SoftResetFixture) => join(f.root, "fail-devkit"),
    expectNoCallsFile: false,
  },
  {
    cause: "a web build failure",
    step: "web-readiness",
    file: (f: SoftResetFixture) => join(f.root, "fail-web"),
    expectNoCallsFile: false,
  },
];

for (const { cause, step, file, expectNoCallsFile } of preCloudFailures) {
  test(`a ${step} failure from ${cause} releases the lock so a fixed rerun proceeds`, () => {
    withSoftResetFixture((f) => {
      const lock = softResetLockPath(f);
      const providerCalls = join(f.root, "calls.jsonl");
      writeFileSync(file(f), "");
      const failed = f.run();
      expect(failed.exitCode).toBe(1);
      const { dir, record } = f.records();
      expect(record.status).toBe("failed");
      expect(
        record.steps
          .slice(-2)
          .map((entry: { label: string; status: string }) => [
            entry.label,
            entry.status,
          ]),
      ).toEqual([
        [step, "failed"],
        ["release-lock", "succeeded"],
      ]);
      // No cloud provider ran, the private logs that explain the failure stay,
      // and the lock is gone.
      if (expectNoCallsFile) expect(existsSync(providerCalls)).toBe(false);
      else expect(hasCloudCall(f.calls())).toBe(false);
      expect(existsSync(join(dir, "private"))).toBe(true);
      expect(existsSync(lock)).toBe(false);
      const stderr = failed.stderr.toString();
      expectStoppedBeforeCloudAndReleasedLock(stderr, step, lock);
      if (step === "runtime-build") {
        expect(stderr).toContain("exit code 8");
        expect(stderr).toContain("bun run build:runtime");
        expect(stderr).toContain("LOCAL_BUILD_STDERR_DIAGNOSTIC");
        expect(stderr).toContain("LOCAL_BUILD_STDOUT_DIAGNOSTIC");
      }
      expectRerunSucceedsAndReleasesLock(f, lock, file(f));
    });
  }, 30_000);
}

test("leftover descendants during a local preflight step still preserve the lock", () => {
  withSoftResetFixture((f) => {
    const lock = softResetLockPath(f);
    writeRootFile(f, "leftover-install");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    const stderr = result.stderr.toString();
    expect(stderr).toContain(
      "Natural-exit descendant cleanup (command failed)",
    );
    expect(stderr).toContain("do not rerun");
    expect(stderr).toContain(`Preserved lock: ${lock}`);
    expectLastStep(f, "install-dependencies", "failed");
    expect(hasCloudCall(f.calls())).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });
}, 30_000);

test("API preflight supports empty worker defines under Bash nounset", () => {
  withSoftResetFixture((f) => {
    writeRootFile(f, "empty-worker-defines");
    const result = f.run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const dryRuns = f.calls().filter((call) => call.includes("--dry-run"));
    expect(dryRuns).toHaveLength(1);
    expect(dryRuns[0]).toContain("wrangler");
    expect(dryRuns[0]).not.toContain("--define");
    expect(f.records().record.status).toBe("succeeded");
  });
}, 30_000);

test("replacement override is preserved and detected before downtime", () => {
  runFaultFixture("replace-override", {}, (f) => {
    expect(
      readFileSync(
        join(f.repo, "terraform/stacks/prod/storage/soft_reset_override.tf"),
        "utf8",
      ),
    ).toBe("foreign replacement");
    expect(hasCalledScript(f, "deployApiMaintenance.sh")).toBe(false);
  });
}, 30_000);

test("a replaced active lock stops the owner without removing the replacement", () => {
  runFaultFixture("replace-lock", { failedLabel: "maintenance" }, (f) => {
    expect(readFileSync(join(softResetLockPath(f), "owner.json"), "utf8")).toBe(
      "foreign owner",
    );
    expect(hasCalledScript(f, "drop-postgres-owned.sh")).toBe(false);
  });
}, 30_000);

test("source changes during maintenance stop before any data deletion", () => {
  runFaultFixture(
    "dirty-during-maintenance",
    { failedLabel: "maintenance", stderrContains: "pinned commit" },
    (f) => {
      expect(hasCalledScript(f, "drop-postgres-owned.sh")).toBe(false);
    },
  );
}, 30_000);

test("SIGINT during local website-readiness preserves the lock and skips screenshot advice", async () => {
  await withSpawnedReset(
    "block-website",
    async ({ f, child, stdout, stderr, pids }) => {
      child.kill("SIGINT");
      await expectTerminatedWithinBudget(
        child,
        130,
        "reset did not terminate local preflight group within cleanup budget",
      );
      await waitFor(() => pids.every((pid) => !alive(pid)), 3000);
      expect(f.records().record.status).toBe("interrupted");
      expectLastStep(f, "website-readiness", "interrupted");
      expect(hasCloudCall(f.calls())).toBe(false);
      expect(existsSync(softResetLockPath(f))).toBe(true);
      const errText = await stderr;
      expect(errText).toContain("Interrupted; manual recovery required.");
      expect(errText).toContain("do not rerun");
      expect(errText).not.toContain("capture-artifacts");
      expect(await stdout).toContain("total\tinterrupted");
    },
  );
}, 25_000);

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)(
  "%s stops own uncooperative process group and retains interrupted timing",
  async (signal, exitCode) => {
    await withSpawnedReset(
      "block-maintenance",
      async ({ f, child, stdout, stderr, pids }) => {
        const clone = join(f.root, "second-clone");
        cpSync(f.repo, clone, { recursive: true });
        const contender = Bun.spawnSync(
          [
            process.execPath,
            join(clone, "scripts/deploy/softReset/softReset.ts"),
            ...f.command.slice(2),
          ],
          { cwd: clone, env: f.env },
        );
        expect(contender.exitCode).toBe(1);
        expect(contender.stderr.toString()).toContain("lock exists");
        expect(pids.every(alive)).toBe(true);
        child.kill(signal);
        await expectTerminatedWithinBudget(
          child,
          exitCode,
          "reset did not terminate its child group within cleanup budget",
        );
        expect(f.records().record.status).toBe("interrupted");
        await waitFor(() => pids.every((pid) => !alive(pid)), 3000);
        expectLastStep(f, "maintenance", "interrupted");
        expect(f.records().record.steps.at(-1).elapsedMs).toBeGreaterThan(0);
        expect(existsSync(join(f.records().dir, "private"))).toBe(true);
        expect(existsSync(softResetLockPath(f))).toBe(true);
        expect(await stdout).toContain("total\tinterrupted");
        expect(await stderr).toContain("do not rerun");
        expect(hasCalledScript(f, "drop-postgres-owned.sh")).toBe(false);
      },
    );
  },
  25_000,
);
