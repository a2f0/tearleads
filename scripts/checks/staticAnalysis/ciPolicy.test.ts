import { expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { ciDiffRange, ciScopes } from "../ciPolicy";

const repoRoot = resolve(import.meta.dir, "../../..");

function assertCiSuccess(needs: unknown) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "node_modules/.bin/agent-tool",
      "ci",
      "gate",
      "-",
      "--policy",
      "scripts/checks/ciGate.json",
    ],
    {
      cwd: repoRoot,
      stdin: Buffer.from(JSON.stringify(needs)),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) {
    const report = JSON.parse(result.stdout.toString());
    throw new Error(report.errors.join("\n"));
  }
}

const requiredJobs = [
  "core-wasm",
  "lint",
  "lint-static",
  "models",
  "build",
  "test",
  "e2e",
  "postgres-concurrency",
  "windows",
] as const;

const conditionalJobOutputs = {
  "windows-native": "core",
  core: "core",
  "core-bindings": "bindings",
  native: "native",
  proofs: "proofs",
  terraform: "terraform",
} as const;

const successful = () => ({
  changes: {
    result: "success",
    outputs: {
      bindings: "false",
      core: "false",
      native: "false",
      proofs: "false",
      terraform: "false",
    },
  },
  ...Object.fromEntries(
    requiredJobs.map((job) => [job, { result: "success" }]),
  ),
  ...Object.fromEntries(
    Object.keys(conditionalJobOutputs).map((job) => [
      job,
      { result: "skipped" },
    ]),
  ),
});

test("required core, native, Lean proof, and Terraform jobs must succeed, never skip", () => {
  const entries = Object.entries(conditionalJobOutputs);
  for (const [job, output] of entries) {
    const needs = successful();
    needs.changes.outputs = { ...needs.changes.outputs, [output]: "true" };
    const passing: Record<string, unknown> = { ...needs };
    for (const [name, group] of entries) {
      if (group === output) passing[name] = { result: "success" };
    }
    expect(() =>
      assertCiSuccess({ ...passing, [job]: { result: "skipped" } }),
    ).toThrow(new RegExp(`^${job}: expected (?:success|skipped)[.,]`, "m"));
    expect(() => assertCiSuccess(passing)).not.toThrow();
    for (const result of ["failure", "cancelled", "pending"]) {
      expect(() => assertCiSuccess({ ...passing, [job]: { result } })).toThrow(
        job,
      );
    }
  }
});

test("diff selection validates SHAs and defaults to all scopes without a base", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  expect(ciDiffRange(base, head)).toBe(`${base}...${head}`);
  for (const missing of [undefined, "", "0".repeat(40)]) {
    expect(ciDiffRange(missing, head)).toBeUndefined();
  }
  for (const invalid of [
    undefined,
    "",
    "main",
    "--output=bad",
    "c".repeat(39),
  ]) {
    expect(() => ciDiffRange(base, invalid)).toThrow("full base and head");
  }
  expect(() => ciDiffRange("main", head)).toThrow("full base and head");
});

test("requires every applicable check and permits only explicitly irrelevant skips", () => {
  expect(() => assertCiSuccess(successful())).not.toThrow();
  for (const job of Object.keys(successful())) {
    for (const result of ["failure", "cancelled", "pending"]) {
      expect(() =>
        assertCiSuccess({ ...successful(), [job]: { result } }),
      ).toThrow(new RegExp(`^${job}: expected (?:success|skipped)[.,]`, "m"));
    }
  }
  for (const job of [
    "changes",
    "core-wasm",
    "lint",
    "lint-static",
    "models",
    "build",
    "test",
    "e2e",
    "postgres-concurrency",
    "windows",
  ]) {
    expect(() =>
      assertCiSuccess({ ...successful(), [job]: { result: "skipped" } }),
    ).toThrow(new RegExp(`^${job}: expected (?:success|skipped)[.,]`, "m"));
  }
  expect(() => assertCiSuccess({})).toThrow();
  expect(() =>
    assertCiSuccess({ ...successful(), changes: { result: "success" } }),
  ).toThrow();
}, 20_000);

test("selects native, proof, and infrastructure checks without skipping their dependencies", () => {
  expect(ciScopes(["docs/example.md"])).toEqual({
    bindings: false,
    core: false,
    native: false,
    proofs: false,
    terraform: false,
  });
  // The core's tests replay the Lean vectors and read the schema and API
  // references.
  for (const [path, bindings] of [
    ["packages/core/crates/tearleads-core/src/lib.rs", true],
    ["packages/core/crates/tearleads-core/src/transparency/verify.rs", true],
    ["formal/lean/vectors/transparency.json", false],
    ["generated/database/sqlite.json", false],
    ["generated/openapi.json", false],
  ] as const) {
    expect(ciScopes([path])).toMatchObject({ bindings, core: true });
  }
  // The live-API suites run the built core against the API and the SDK, so a
  // change to those, to what they are made of, or to the runner runs the suites.
  // It leaves the Rust crates as they are.
  for (const path of [
    "packages/api/src/routes/documents/sync.ts",
    "packages/api/test/helpers/rustLiveApiParityServer.ts",
    "packages/api-shared/src/schema.ts",
    "packages/client-sdk/src/index.ts",
    "packages/sqlite-instance/src/index.ts",
    "packages/crypto/src/index.ts",
    "packages/test-utils/src/index.ts",
    "scripts/testing/runRustLiveApiParity.ts",
    "scripts/testing/rustLiveApiSuites.ts",
  ]) {
    expect(ciScopes([path])).toMatchObject({ bindings: true, core: false });
  }
  expect(
    ciScopes(["formal/lean/Tearleads/Transparency/Verify.lean"]).core,
  ).toBe(false);
  expect(ciScopes(["packages/app-capacitor/ios/App/App.swift"]).native).toBe(
    true,
  );
  for (const path of [
    "scripts/checks/testNativePurchaseBridge.sh",
    "scripts/lib/installDependencies.sh",
    "scripts/lib/checkRoot.ts",
    "scripts/testing/runVerifiedTurbo.ts",
    // The Android build renders its launcher and splash images from these.
    "assets/brand/logo.svg",
    "agent-tool.json",
    "scripts/lib/buildBrandImages.sh",
  ]) {
    expect(ciScopes([path]).native).toBe(true);
  }
  for (const path of [
    "formal/lean/Tearleads/Transparency/Verify.lean",
    "formal/lean/vectors/transparency.json",
    "scripts/protocol/generateProtocolProofVectors.ts",
    "scripts/protocol/leanTools.ts",
  ]) {
    expect(ciScopes([path]).proofs).toBe(true);
  }
  // The replay suites cover production changes against the committed vectors,
  // so neither the Rust engine, its TypeScript callers, nor the TLA+ models
  // need Lean.
  for (const path of [
    "packages/core/crates/tearleads-core/src/transparency/verify.rs",
    "packages/crypto/src/keying/transparency/transparencyProofs.ts",
    "formal/tla/document-sync/DocumentKeyringReachability.tla",
  ]) {
    expect(ciScopes([path]).proofs).toBe(false);
  }
  expect(ciScopes(["terraform/main.tf"]).terraform).toBe(true);
  for (const path of [
    "scripts/deploy/deployStaging.sh",
    "scripts/deploy/deployProduction.sh",
    "packages/api/scripts/deployApi.sh",
    "packages/api/wrangler.jsonc",
    "packages/app-web/scripts/deployAppWeb.sh",
    "packages/app-web/wrangler.app.jsonc",
  ]) {
    expect(ciScopes([path]).terraform).toBe(true);
  }
  for (const path of [
    ".github/workflows/ci.yml",
    ".mise.toml",
    "mise.lock",
    "bun.lock",
    "scripts/checks/ciPolicy.ts",
  ]) {
    expect(ciScopes([path])).toEqual({
      bindings: true,
      core: true,
      native: true,
      proofs: true,
      terraform: true,
    });
  }
});

test("each long suite runs in exactly one CI job and every shard runs", async () => {
  const root = `${import.meta.dir}/../../..`;
  const ci = Bun.YAML.parse(
    await Bun.file(`${root}/.github/workflows/ci.yml`).text(),
  ) as {
    jobs: Record<
      string,
      {
        steps?: { name?: string; run?: string }[];
        strategy?: {
          matrix?: { include?: { filter?: string; args?: string }[] };
        };
      }
    >;
  };
  const { build, test: matrix } = ci.jobs;
  const entries = matrix?.strategy?.matrix?.include ?? [];
  const suites = [...new Set(entries.map(({ filter }) => filter))];
  const run = build?.steps?.find(({ name }) => name === "Run tests")?.run;
  const excluded = [...(run ?? "").matchAll(/--filter='!([^']+)'/g)].map(
    ([, name]) => name,
  );
  expect(suites.length).toBeGreaterThan(0);
  expect(excluded.toSorted()).toEqual(suites.toSorted());

  // A split suite must still run every file exactly once: its shards are 1/N
  // through N/N.
  const lanes = new Map<string, string[]>();
  for (const { filter, args = "" } of entries) {
    const words = args.split(" ").filter(Boolean);
    const shard = words.find((word) => word.startsWith("--shard="));
    const lane = filter ?? "";
    lanes.set(lane, [...(lanes.get(lane) ?? []), shard ?? "whole"]);
  }
  for (const [lane, shards] of lanes) {
    if (shards.includes("whole")) {
      expect(shards, lane).toEqual(["whole"]);
      continue;
    }
    const total = shards.length;
    expect(shards.toSorted(), lane).toEqual(
      Array.from(
        { length: total },
        (_, index) => `--shard=${index + 1}/${total}`,
      ).toSorted(),
    );
  }
});

// Bun cuts the path-sorted files by the timings table, so shards that read
// different tables or arguments could skip a file or run one twice. The table
// comes from the package's test script, so it sits in the package and Turbo
// hashes it with the shard's other inputs.
test("every lane's shards share their arguments and a timings table", async () => {
  const ci = Bun.YAML.parse(
    await Bun.file(`${repoRoot}/.github/workflows/ci.yml`).text(),
  ) as {
    jobs: Record<
      string,
      {
        strategy?: {
          matrix?: { include?: { filter?: string; args?: string }[] };
        };
      }
    >;
  };
  const { test: testJob } = ci.jobs;
  const entries = testJob?.strategy?.matrix?.include ?? [];
  const lanes = new Map<string, { rests: Set<string>; sharded: boolean }>();
  for (const { filter = "", args = "" } of entries) {
    const words = args.split(" ").filter(Boolean);
    const rest = words.filter((word) => !word.startsWith("--shard="));
    const lane = lanes.get(filter) ?? { rests: new Set(), sharded: false };
    lane.rests.add(rest.join(" "));
    lane.sharded ||= rest.length < words.length;
    lanes.set(filter, lane);
  }
  type Manifest = { name: string; scripts?: { test?: string } };
  const manifests = new Map<string, { dir: string; test: string }>();
  for (const path of new Bun.Glob("packages/*/package.json").scanSync(
    repoRoot,
  )) {
    const { name, scripts }: Manifest = await Bun.file(
      `${repoRoot}/${path}`,
    ).json();
    manifests.set(name, { dir: dirname(path), test: scripts?.test ?? "" });
  }
  for (const [lane, { rests, sharded }] of lanes) {
    expect(rests.size, lane).toBe(1);
    expect([...rests][0], lane).not.toContain("--timings");
    const manifest = manifests.get(lane);
    expect(manifest, lane).toBeDefined();
    if (!sharded) continue;
    // Without a table Bun deals the files round-robin, so one shard can draw
    // a suite's slowest files; a missing table falls back to that silently.
    const table = /--timings=(\S+)/.exec(manifest?.test ?? "")?.[1];
    expect(table, `${lane} test script passes --timings`).toBeDefined();
    const timings: { version: number; files: Record<string, number> } =
      await Bun.file(`${repoRoot}/${manifest?.dir}/${table}`).json();
    expect(timings.version, lane).toBe(1);
    expect(Object.keys(timings.files).length, lane).toBeGreaterThan(0);
  }
});

test("the required gate always evaluates all jobs and platform workflows are callable", async () => {
  const root = `${import.meta.dir}/../../..`;
  const ci = Bun.YAML.parse(
    await Bun.file(`${root}/.github/workflows/ci.yml`).text(),
  ) as {
    on: Record<string, unknown>;
    jobs: Record<
      string,
      {
        if?: string;
        needs?: string[];
        uses?: string;
        steps?: { run?: string }[];
      }
    >;
  };
  expect(ci.on).toHaveProperty("pull_request");
  // Every merge to main runs CI, with no path filter, so a break shows there.
  expect(ci.on).toHaveProperty("push", { branches: ["main"] });
  const { gate, build, test: suites, e2e, windows } = ci.jobs;
  expect(gate?.if).toBe("always()");
  expect(gate?.needs?.toSorted()).toEqual(Object.keys(successful()).toSorted());
  expect(build?.if).toBeUndefined();
  expect(suites?.if).toBeUndefined();
  // The push gate runs no tests, so the browser suite runs only here.
  expect(e2e?.if).toBeUndefined();
  // Windows always runs whenever core-wasm succeeds, whether the parallel
  // windows-native prebuild ran or was skipped on non-core changes.
  expect(windows?.if).toBe(
    "!cancelled() && needs.core-wasm.result == 'success' && (needs.windows-native.result == 'success' || needs.windows-native.result == 'skipped')",
  );
  const platformWorkflows =
    "core-wasm core core-bindings lint-static windows-native windows native models terraform".split(
      " ",
    );
  for (const job of platformWorkflows) {
    const path = ci.jobs[job]?.uses;
    expect(path).toBeDefined();
    const platform = Bun.YAML.parse(
      await Bun.file(`${root}/${path}`).text(),
    ) as {
      on: Record<string, unknown>;
    };
    expect(platform.on).toHaveProperty("workflow_call");
  }
});

test("Web E2E runs every Playwright shard through verified Turbo", async () => {
  const ci = Bun.YAML.parse(
    await Bun.file(`${repoRoot}/.github/workflows/ci.yml`).text(),
  ) as {
    jobs: Record<
      string,
      {
        strategy?: { "fail-fast"?: boolean; matrix?: { shard?: string[] } };
        env?: Record<string, string>;
        steps?: { name?: string; run?: string; with?: { name?: string } }[];
      }
    >;
  };
  const { e2e } = ci.jobs;
  const shards = e2e?.strategy?.matrix?.shard ?? [];
  // Every spec runs exactly once: the shards are 1/N through N/N.
  expect(shards.length).toBeGreaterThan(1);
  expect(shards).toEqual(
    Array.from(
      { length: shards.length },
      (_, i) => `${i + 1}/${shards.length}`,
    ),
  );
  expect(e2e?.strategy?.["fail-fast"]).toBe(false);
  // Written apart so the literal is not mistaken for a template placeholder.
  expect(e2e?.env).toEqual({ E2E_SHARD: "$" + "{{ matrix.shard }}" });
  const step = (name: string) => e2e?.steps?.find((s) => s.name === name);
  expect(step("Run E2E tests")?.run).toBe(
    'bun scripts/testing/runVerifiedTurbo.ts e2e --filter=app-web -- "--shard=$E2E_SHARD"',
  );
  // Browsers come from the same shard's listing, so none it runs is missing.
  expect(step("Install Playwright browsers")?.run).toBe(
    'sh scripts/testing/installPlaywrightBrowsers.sh "$E2E_SHARD"',
  );
  const install = await Bun.file(
    `${repoRoot}/scripts/testing/installPlaywrightBrowsers.sh`,
  ).text();
  expect(install).toContain('e2eShardBrowsers.ts "$shard"');
  // A runner whose update listed no Ubuntu index still finds the fonts
  // Playwright installs: the archive is named before the install runs.
  expect(install.indexOf("ubuntu-archive.sources")).toBeGreaterThan(-1);
  expect(install.indexOf("ubuntu-archive.sources")).toBeLessThan(
    install.indexOf("playwright install --with-deps"),
  );
  // Shards fail independently, so each keeps its own failure output.
  expect(step("Upload Playwright failure output")?.with?.name).toContain(
    "$" + "{{ strategy.job-index }}",
  );
});

test("Lint checks a pull request's branch name without interpolating it", async () => {
  const root = `${import.meta.dir}/../../..`;
  const ci = Bun.YAML.parse(
    await Bun.file(`${root}/.github/workflows/ci.yml`).text(),
  ) as {
    jobs: Record<
      string,
      {
        steps?: {
          name?: string;
          if?: string;
          env?: Record<string, string>;
          run?: string;
        }[];
      }
    >;
  };
  const { lint } = ci.jobs;
  const steps = lint?.steps ?? [];
  const names = steps.map(({ name }) => name);
  const check = steps.find(({ name }) => name === "Check branch name");
  const { BRANCH_NAME: branchName } = check?.env ?? {};
  expect(check?.if).toBe("github.event_name == 'pull_request'");
  expect(branchName).toMatch(/^\$\{\{ github\.head_ref \}\}$/);
  expect(check?.run).toContain('"$GITHUB_SHA" "$BRANCH_NAME" 0 |');
  expect(check?.run).toContain("bun run agent-tool branch check --pre-push");
  if (!check?.run) throw new Error("missing CI branch check");
  for (const name of ["feat/valid", "--", "--pre-push", "--help"]) {
    const result = Bun.spawnSync(["sh", "-c", check.run], {
      cwd: repoRoot,
      env: { ...process.env, GITHUB_SHA: "a".repeat(40), BRANCH_NAME: name },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, name).toBe(name === "feat/valid" ? 0 : 1);
    expect(JSON.parse(result.stdout.toString()).branches[0].name).toBe(name);
  }
  const position = names.indexOf("Check branch name");
  expect(position).toBeGreaterThan(names.indexOf("Install dependencies"));
  expect(position).toBeLessThan(names.indexOf("Run lint checks"));
  for (const job of Object.values(ci.jobs)) {
    for (const { run } of job.steps ?? []) {
      expect(run ?? "").not.toContain("github.head_ref");
    }
  }
});
