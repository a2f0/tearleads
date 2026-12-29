import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./softReset.testUtils";

function runRuntimeDriver(
  f: ReturnType<typeof fixture>,
  name: string,
  body: string,
  extraImport = "",
) {
  const driver = join(f.root, name);
  writeFileSync(
    driver,
    `
import { ResetRun } from ${JSON.stringify(join(f.repo, "scripts/deploy/softReset/softResetRuntime.ts"))};
${extraImport}
const run = new ResetRun(${JSON.stringify(f.repo)}, "prod");
${body}
`,
  );
  return Bun.spawnSync([process.execPath, driver], {
    cwd: f.repo,
    env: f.env,
  });
}

test.each([
  ["none", 1, "failed", "terraform-state"],
  ["SIGHUP", 129, "interrupted", "terraform-state"],
  ["none", 1, "failed", "bounded-command"],
  ["SIGHUP", 129, "interrupted", "bounded-command"],
] as const)(
  "spawn error with queued signal %s exit=%s status=%s policy=%s retains evidence",
  (signal, code, status, policy) => {
    const f = fixture();
    try {
      const result = runRuntimeDriver(
        f,
        "spawn-error.ts",
        `
let success = false;
try {
  await run.step("missing-command", () => run.exec(["missing-cancel-fixture-executable"], ${JSON.stringify(policy)}));
  writeFileSync(${JSON.stringify(join(f.root, "later-step"))}, "");
  success = true;
} catch (error) { console.error(String(error)); }
${signal === "none" ? "" : `process.kill(process.pid, ${JSON.stringify(signal)});`}
process.exitCode = await run.finish(success);`,
        'import { writeFileSync } from "node:fs";',
      );
      expect(result.exitCode, result.stderr.toString()).toBe(code);
      expect(result.stderr.toString()).toContain(
        "Could not start required command",
      );
      expect(existsSync(join(f.root, "later-step"))).toBe(false);
      expect(f.records().record.status).toBe(status);
      expect(f.records().record.steps.at(-1).status).toBe("failed");
      expect(existsSync(join(f.records().dir, "private"))).toBe(true);
      expect(
        existsSync(join(f.home, ".local/state/tearleads-soft-reset/prod.lock")),
      ).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  10_000,
);

test.each([
  ["bounded-command", false],
  ["terraform-state", true],
] as const)(
  "localStep failing with %s preservesLock=%s",
  (policy, preservesLock) => {
    const f = fixture();
    try {
      const result = runRuntimeDriver(
        f,
        "local-policy.ts",
        `
try {
  await run.localStep("runtime-build", () => run.exec(["missing-cancel-fixture-executable"], ${JSON.stringify(policy)}));
} catch (error) { console.error(String(error)); }
process.exitCode = await run.finish(false);`,
      );
      expect(result.exitCode, result.stderr.toString()).toBe(1);
      expect(
        existsSync(join(f.home, ".local/state/tearleads-soft-reset/prod.lock")),
      ).toBe(preservesLock);
      expect(result.stderr.toString()).toContain(
        preservesLock ? "Preserved lock:" : "Released lock:",
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  10_000,
);

test.each([
  ["cloud step", "step", "bounded-command", "{}"],
  ["terraform-state policy", "localStep", "terraform-state", "{}"],
  ["extraEnv credentials", "localStep", "bounded-command", '{ TOKEN: "x" }'],
] as const)(
  "exec refuses local-build-tail for %s",
  (_label, method, policy, extraEnv) => {
    const f = fixture();
    try {
      const result = runRuntimeDriver(
        f,
        "tail-guard.ts",
        `
try {
  await run.${method}("guard-check", () =>
    run.exec(["true"], ${JSON.stringify(policy)}, ${extraEnv}, run.root, "local-build-tail"),
  );
} catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
process.exitCode = await run.finish(false);`,
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(
        "Terminal failure tails are permitted only for secret-free local bounded commands.",
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  10_000,
);
