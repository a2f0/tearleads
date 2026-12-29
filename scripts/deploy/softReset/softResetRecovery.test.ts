import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fixture } from "./softReset.testUtils";

function hasCloudCall(calls: string[][]) {
  return calls.some((call) =>
    /^(run-.*-stack\.sh|curl|psql|aws|deployApiMaintenance\.sh|drop-postgres-owned\.sh|empty-r2-bucket\.sh|deployApi\.sh|verifyApi\.sh|deployAppWeb\.sh|deployWebsite\.sh)$/.test(
      call[0] ?? "",
    ),
  );
}

test("screenshot/build readiness failure explains recovery before cloud calls and releases the lock", () => {
  const f = fixture();
  const lock = join(f.home, ".local/state/tearleads-soft-reset/prod.lock");
  try {
    writeFileSync(join(f.root, "fail-website"), "");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    const stderr = result.stderr.toString();
    expect(stderr).toContain("capture-artifacts");
    expect(stderr).toContain("exit code 7");
    expect(stderr).toContain("softResetPreflight.sh prod website");
    expect(stderr).toContain("/private/command-");
    expect(stderr).not.toContain("SECRET_CANARY");
    expect(stderr).toContain(
      "Stopped at website-readiness, before any cloud call",
    );
    expect(stderr).toContain(`Released lock: ${lock}`);
    expect(stderr).not.toContain("do not rerun");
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

    rmSync(join(f.root, "fail-website"));
    const rerun = f.run();
    expect(rerun.exitCode, rerun.stderr.toString()).toBe(0);
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

// Pre-cloud local failures release the lock so a fixed rerun proceeds cleanly.
const preCloudFailures = [
  {
    cause: "missing secrets",
    step: "credentials",
    file: (f: ReturnType<typeof fixture>) => join(f.root, "missing-secrets"),
    expectNoCallsFile: true,
  },
  {
    cause: "an uncommitted file",
    step: "credentials",
    file: (f: ReturnType<typeof fixture>) => join(f.repo, "uncommitted.txt"),
    expectNoCallsFile: true,
  },
  {
    cause: "a frozen install failure",
    step: "install-dependencies",
    file: (f: ReturnType<typeof fixture>) => join(f.root, "fail-install"),
    expectNoCallsFile: false,
  },
  {
    cause: "a runtime build failure",
    step: "runtime-build",
    file: (f: ReturnType<typeof fixture>) => join(f.root, "fail-runtime-build"),
    expectNoCallsFile: false,
  },
  {
    cause: "a devkit config failure",
    step: "devkit-config",
    file: (f: ReturnType<typeof fixture>) => join(f.root, "fail-devkit"),
    expectNoCallsFile: false,
  },
  {
    cause: "a web build failure",
    step: "web-readiness",
    file: (f: ReturnType<typeof fixture>) => join(f.root, "fail-web"),
    expectNoCallsFile: false,
  },
];

for (const { cause, step, file, expectNoCallsFile } of preCloudFailures) {
  test(`a ${step} failure from ${cause} releases the lock so a fixed rerun proceeds`, () => {
    const f = fixture();
    const lock = join(f.home, ".local/state/tearleads-soft-reset/prod.lock");
    const providerCalls = join(f.root, "calls.jsonl");
    try {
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
      expect(failed.stderr.toString()).toContain(
        `Stopped at ${step}, before any cloud call`,
      );
      expect(failed.stderr.toString()).toContain(`Released lock: ${lock}`);
      expect(failed.stderr.toString()).not.toContain("do not rerun");
      expect(failed.stderr.toString()).not.toContain("SECRET_CANARY");
      if (step === "runtime-build") {
        expect(failed.stderr.toString()).toContain("exit code 8");
        expect(failed.stderr.toString()).toContain("bun run build:runtime");
        expect(failed.stderr.toString()).toContain(
          "LOCAL_BUILD_STDERR_DIAGNOSTIC",
        );
        expect(failed.stderr.toString()).toContain(
          "LOCAL_BUILD_STDOUT_DIAGNOSTIC",
        );
      }

      rmSync(file(f));
      const rerun = f.run();
      expect(rerun.exitCode, rerun.stderr.toString()).toBe(0);
      expect(existsSync(lock)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 30_000);
}

test("leftover descendants during a local preflight step still preserve the lock", () => {
  const f = fixture();
  const lock = join(f.home, ".local/state/tearleads-soft-reset/prod.lock");
  try {
    writeFileSync(join(f.root, "leftover-install"), "");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      "Natural-exit descendant cleanup (command failed)",
    );
    expect(result.stderr.toString()).toContain("do not rerun");
    expect(result.stderr.toString()).toContain(`Preserved lock: ${lock}`);
    expect(f.records().record.steps.at(-1)).toMatchObject({
      label: "install-dependencies",
      status: "failed",
    });
    expect(hasCloudCall(f.calls())).toBe(false);
    expect(existsSync(lock)).toBe(true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

test("API preflight supports empty worker defines under Bash nounset", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "empty-worker-defines"), "");
    const result = f.run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const dryRuns = f.calls().filter((call) => call.includes("--dry-run"));
    expect(dryRuns).toHaveLength(1);
    expect(dryRuns[0]).toContain("wrangler");
    expect(dryRuns[0]).not.toContain("--define");
    expect(f.records().record.status).toBe("succeeded");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

test("replacement override is preserved and detected before downtime", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "replace-override"), "");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    expect(
      readFileSync(
        join(f.repo, "terraform/stacks/prod/storage/soft_reset_override.tf"),
        "utf8",
      ),
    ).toBe("foreign replacement");
    expect(
      f.calls().some((call) => call[0] === "deployApiMaintenance.sh"),
    ).toBe(false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

test("a replaced active lock stops the owner without removing the replacement", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "replace-lock"), "");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    expect(
      readFileSync(
        join(f.home, ".local/state/tearleads-soft-reset/prod.lock/owner.json"),
        "utf8",
      ),
    ).toBe("foreign owner");
    expect(f.records().record.steps.at(-1).label).toBe("maintenance");
    expect(f.calls().some((call) => call[0] === "drop-postgres-owned.sh")).toBe(
      false,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

test("source changes during maintenance stop before any data deletion", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "dirty-during-maintenance"), "");
    const result = f.run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("pinned commit");
    expect(f.records().record.steps.at(-1).label).toBe("maintenance");
    expect(f.calls().some((call) => call[0] === "drop-postgres-owned.sh")).toBe(
      false,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 30_000);

async function waitFor(check: () => boolean, milliseconds: number) {
  const deadline = performance.now() + milliseconds;
  while (!check()) {
    if (performance.now() >= deadline)
      throw new Error("fixture deadline exceeded");
    await Bun.sleep(25);
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("SIGINT during local website-readiness preserves the lock and skips screenshot advice", async () => {
  const f = fixture();
  const lock = join(f.home, ".local/state/tearleads-soft-reset/prod.lock");
  writeFileSync(join(f.root, "block-website"), "");
  const child = Bun.spawn(f.command, {
    cwd: f.repo,
    env: f.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  let pids: number[] = [];
  try {
    await waitFor(() => existsSync(join(f.root, "child-pids.json")), 15_000);
    pids = JSON.parse(readFileSync(join(f.root, "child-pids.json"), "utf8"));
    child.kill("SIGINT");
    expect(
      await Promise.race([
        child.exited,
        Bun.sleep(3000).then(() => {
          throw new Error(
            "reset did not terminate local preflight group within cleanup budget",
          );
        }),
      ]),
    ).toBe(130);
    await waitFor(() => pids.every((pid) => !alive(pid)), 3000);
    expect(f.records().record.status).toBe("interrupted");
    expect(f.records().record.steps.at(-1)).toMatchObject({
      label: "website-readiness",
      status: "interrupted",
    });
    expect(hasCloudCall(f.calls())).toBe(false);
    expect(existsSync(lock)).toBe(true);
    const errText = await stderr;
    expect(errText).toContain("Interrupted; manual recovery required.");
    expect(errText).toContain("do not rerun");
    expect(errText).not.toContain("capture-artifacts");
    expect(await stdout).toContain("total\tinterrupted");
  } finally {
    child.kill("SIGKILL");
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    rmSync(f.root, { recursive: true, force: true });
  }
}, 25_000);

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)(
  "%s stops own uncooperative process group and retains interrupted timing",
  async (signal, exitCode) => {
    const f = fixture();
    writeFileSync(join(f.root, "block-maintenance"), "");
    const child = Bun.spawn(f.command, {
      cwd: f.repo,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    let pids: number[] = [];
    try {
      await waitFor(() => existsSync(join(f.root, "child-pids.json")), 15_000);
      pids = JSON.parse(readFileSync(join(f.root, "child-pids.json"), "utf8"));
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
      expect(
        await Promise.race([
          child.exited,
          Bun.sleep(3000).then(() => {
            throw new Error(
              "reset did not terminate its child group within cleanup budget",
            );
          }),
        ]),
      ).toBe(exitCode);
      expect(f.records().record.status).toBe("interrupted");
      await waitFor(() => pids.every((pid) => !alive(pid)), 3000);
      expect(f.records().record.steps.at(-1)).toMatchObject({
        label: "maintenance",
        status: "interrupted",
      });
      expect(f.records().record.steps.at(-1).elapsedMs).toBeGreaterThan(0);
      expect(existsSync(join(f.records().dir, "private"))).toBe(true);
      expect(
        existsSync(join(f.home, ".local/state/tearleads-soft-reset/prod.lock")),
      ).toBe(true);
      expect(await stdout).toContain("total\tinterrupted");
      expect(await stderr).toContain("do not rerun");
      expect(
        f.calls().some((call) => call[0] === "drop-postgres-owned.sh"),
      ).toBe(false);
    } finally {
      child.kill("SIGKILL");
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  25_000,
);
