import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isTurboDryRunAllHit,
  runTurboCacheProbe,
} from "../../testing/isTurboCacheHit";

interface Workflow {
  env?: { TURBO_FORCE?: string };
  jobs: Record<
    string,
    {
      if?: string;
      needs?: string | string[];
      uses?: string;
      with?: { force?: boolean | string };
      steps?: {
        id?: string;
        name?: string;
        uses?: string;
        if?: string;
        run?: string;
        with?: {
          "server-port"?: number | string;
          install_args?: string;
        };
        env?: {
          CI_TURBO_PROTOCOL_CACHE?: string;
          CI_DEFER_PROTOCOL_MODELS?: string;
          CI_DEFER_SOFT_RESET_TESTS?: string;
          CI_FAST_CHECKS_PART?: string;
        };
      }[];
      strategy?: { matrix?: { include?: { check?: string }[] } };
    }
  >;
}

async function workflow(name: string) {
  return Bun.YAML.parse(
    await Bun.file(
      `${import.meta.dir}/../../../.github/workflows/${name}.yml`,
    ).text(),
  ) as Workflow;
}

test("nightly CI forces every cacheable lane, including reusable platform workflows", async () => {
  const nightly = await workflow("uncached-tests");
  const { checks } = nightly.jobs;
  expect(checks?.uses).toBe("./.github/workflows/ci.yml");
  expect(checks?.with?.force).toBe(true);
  const ci = await workflow("ci");
  const force =
    "$" + "{{ inputs.force || github.event_name == 'workflow_dispatch' }}";
  expect(ci.env?.TURBO_FORCE).toBe(force);
  for (const name of ["windows", "windows-native", "native", "models"]) {
    const job = ci.jobs[name];
    expect(job?.with?.force).toBe(force);
    const path = job?.uses;
    expect(path).toBeDefined();
    const platform = Bun.YAML.parse(
      await Bun.file(`${import.meta.dir}/../../../${path}`).text(),
    ) as Workflow;
    expect(platform.env?.TURBO_FORCE).toBe(force);
    const steps = Object.values(platform.jobs).flatMap(
      (lane) => lane.steps ?? [],
    );
    expect(
      steps.some(({ uses }) => uses?.startsWith("rharkor/caching-for-turbo@")),
    ).toBe(true);
    expect(steps.some(({ run }) => run?.includes("CI_TOOLCHAIN="))).toBe(true);
  }
});

test("CI opts into cached model checks and native release tests use the shared task", async () => {
  const ci = await workflow("ci");
  const { lint, models: caller } = ci.jobs;
  expect(caller?.uses).toBe("./.github/workflows/protocol-models.yml");
  const { models } = (await workflow("protocol-models")).jobs;
  const steps = lint?.steps ?? [];
  // Lint leaves the TLC passes to the models job, which caches them.
  expect(
    steps.find(({ run }) => run === "bun run check:fast")?.env
      ?.CI_DEFER_PROTOCOL_MODELS,
  ).toBe("1");
  const check = models?.steps?.find(({ run }) =>
    run?.includes("runCachedProtocolCheck.ts"),
  );
  expect(check?.env?.CI_TURBO_PROTOCOL_CACHE).toBe("1");
  const checks = models?.strategy?.matrix?.include?.map(({ check }) => check);
  expect([...new Set(checks)].toSorted()).toEqual([
    "check:protocol-models",
    "check:protocol-negative-controls",
  ]);
  expect(
    steps.some(
      ({ run }) =>
        run ===
        "bun scripts/testing/runVerifiedTurbo.ts test --filter=app-capacitor",
    ),
  ).toBe(true);
});

test("the soft-reset tests that Lint leaves out run in the required build job", async () => {
  const { lint, build } = (await workflow("ci")).jobs;
  const fast = lint?.steps?.find(({ run }) => run === "bun run check:fast");
  expect(fast?.env?.CI_DEFER_SOFT_RESET_TESTS).toBe("1");
  const step = build?.steps?.find(
    ({ run }) =>
      run === "bun scripts/testing/runVerifiedTurbo.ts test:soft-reset",
  );
  expect(step).toBeDefined();
  expect(step?.if).toBeUndefined();
});

test("CI splits check:fast across Lint (workspace) and lint-static (static)", async () => {
  const { lint, "lint-static": caller } = (await workflow("ci")).jobs;
  expect(lint?.if).toBeUndefined();
  expect(lint?.needs).toBe("core-wasm");
  expect(caller?.if).toBeUndefined();
  expect(caller?.needs).toBeUndefined();
  expect(caller?.uses).toBe("./.github/workflows/lint-static.yml");

  const lintSteps = lint?.steps ?? [];
  const restoreWasmIndex = lintSteps.findIndex(
    ({ uses }) => uses === "./.github/actions/use-core-wasm",
  );
  const workspaceIndex = lintSteps.findIndex(
    ({ run }) => run === "bun run check:fast",
  );
  expect(restoreWasmIndex).toBeGreaterThan(-1);
  expect(workspaceIndex).toBeGreaterThan(restoreWasmIndex);
  const lintMise = lintSteps.find(({ uses }) =>
    uses?.startsWith("jdx/mise-action@"),
  );
  for (const tool of [
    "bun",
    "java",
    "github:oasdiff/oasdiff",
    "github:tlaplus/tlaplus",
  ]) {
    expect(lintMise?.with?.install_args, tool).toContain(tool);
  }
  expect(lintSteps[workspaceIndex]?.env?.CI_FAST_CHECKS_PART).toBe("workspace");

  const { static: lintStatic } = (await workflow("lint-static")).jobs;
  expect(lintStatic?.if).toBeUndefined();
  const staticSteps = lintStatic?.steps ?? [];
  const staticMise = staticSteps.find(({ uses }) =>
    uses?.startsWith("jdx/mise-action@"),
  );
  expect(staticMise?.with?.install_args).toBe("bun shellcheck");
  const staticStep = staticSteps.find(
    ({ run }) => run === "bun run check:fast",
  );
  expect(staticStep?.env?.CI_FAST_CHECKS_PART).toBe("static");
  expect(staticStep?.env?.CI_DEFER_PROTOCOL_MODELS).toBe("1");
  expect(staticStep?.env?.CI_DEFER_SOFT_RESET_TESTS).toBe("1");
});

test("every Turbo cache server lets the OS assign its port", async () => {
  // The action's fixed default port is inside Linux's ephemeral range, where an
  // earlier step's outbound socket can already hold it (EADDRINUSE).
  const files = Array.from(
    new Bun.Glob("*.yml").scanSync(
      `${import.meta.dir}/../../../.github/workflows`,
    ),
  );
  const servers = [];
  for (const file of files) {
    const parsed = await workflow(file.replace(/\.yml$/, ""));
    for (const job of Object.values(parsed.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("rharkor/caching-for-turbo@")) {
          servers.push({ file, port: step.with?.["server-port"] });
        }
      }
    }
  }
  expect(servers.length).toBeGreaterThan(0);
  expect(servers.filter(({ port }) => String(port) !== "0")).toEqual([]);
});

test("Web E2E skips WASM restore and Playwright browser install on a Turbo cache hit", async () => {
  const { e2e } = (await workflow("ci")).jobs;
  const steps = e2e?.steps ?? [];
  const byName = new Map(
    steps.map((step, index) => [step.name ?? "", { index, step }]),
  );
  const install = byName.get("Install dependencies");
  const probe = byName.get("Check Turbo cache");
  const restore = byName.get("Restore @tearleads/core WASM");
  const browsers = byName.get("Install Playwright browsers");
  expect(probe?.step.id).toBe("turbo-cache");
  expect(probe?.step.run).toContain(
    'bun scripts/testing/isTurboCacheHit.ts e2e --filter=app-web -- "--shard=$E2E_SHARD"',
  );
  expect(probe?.index).toBeGreaterThan(install?.index ?? -1);
  expect(restore?.index).toBeGreaterThan(probe?.index ?? -1);
  expect(browsers?.index).toBeGreaterThan(probe?.index ?? -1);
  const onMiss = "steps.turbo-cache.outputs.hit != 'true'";
  expect(restore?.step.if).toBe(onMiss);
  expect(browsers?.step.if).toBe(onMiss);
});

test("isTurboDryRunAllHit ignores placeholder tasks and respects TURBO_FORCE", () => {
  expect(
    isTurboDryRunAllHit({
      tasks: [
        { command: "<NONEXISTENT>", cache: { status: "MISS" } },
        { command: "sh build.sh", cache: { status: "HIT" } },
        { command: "playwright test", cache: { status: "HIT" } },
      ],
    }),
  ).toBe(true);
  expect(
    isTurboDryRunAllHit({
      tasks: [
        { command: "sh build.sh", cache: { status: "HIT" } },
        { command: "playwright test", cache: { status: "MISS" } },
      ],
    }),
  ).toBe(false);
  expect(
    isTurboDryRunAllHit({
      tasks: [{ command: "<NONEXISTENT>", cache: { status: "HIT" } }],
    }),
  ).toBe(false);
  expect(isTurboDryRunAllHit({ tasks: [] })).toBe(false);
  expect(isTurboDryRunAllHit(null)).toBe(false);

  const dir = mkdtempSync(join(tmpdir(), "tearleads-turbo-probe-"));
  try {
    const argvFile = join(dir, "argv.json");
    const stub = join(dir, "turbo-stub.sh");
    writeFileSync(
      stub,
      `#!/bin/sh
bun -e 'await Bun.write(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${argvFile}" "$@"
printf '%s\n' '{"tasks":[{"command":"<NONEXISTENT>","cache":{"status":"MISS"}},{"command":"playwright test","cache":{"status":"HIT"}}]}'
`,
    );
    chmodSync(stub, 0o755);
    const args = ["e2e", "--filter=app-web", "--", "--shard=1/4"];
    const baseEnv = { ...process.env, TURBO_FORCE: undefined };

    for (const force of ["true", "1"]) {
      expect(
        runTurboCacheProbe({
          args,
          cwd: dir,
          env: { ...baseEnv, TURBO_FORCE: force },
          turbo: stub,
        }),
      ).toBe(false);
    }
    expect(existsSync(argvFile)).toBe(false);

    expect(
      runTurboCacheProbe({ args, cwd: dir, env: baseEnv, turbo: stub }),
    ).toBe(true);
    expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
      "run",
      "e2e",
      "--filter=app-web",
      "--dry=json",
      "--",
      "--shard=1/4",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
