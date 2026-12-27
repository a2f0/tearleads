import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cacheFixture } from "./turboCache.testUtils";

interface Manifest {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
}

const models = "//#check:protocol-models";
const negative = "//#check:protocol-negative-controls";
const postgres = "//#test:postgres-concurrency";
const windows = "//#test:windows-ci";
const native = [
  "//#test:native-android-ci",
  "app-capacitor#test:native-ios-ci",
] as const;
const [android, ios] = native;
const coreWasm = "@tearleads/core#build:wasm";
const coreEngineApp = "@tearleads/core#build:engine-wasm:app";
const coreEngineDev = "@tearleads/core#build:engine-wasm:dev";
const coreNative = "@tearleads/core#build:native";
const coreBins = [coreWasm, coreEngineApp, coreEngineDev, coreNative] as const;
const coreOutputs = [...coreBins, "@tearleads/core#build", windows] as const;
const softReset = "//#test:soft-reset";

test("website source and its version bump preserve unrelated task hashes", () => {
  const repo = cacheFixture();
  try {
    repo.write("packages/website/src/page.astro", "<h1>New copy</h1>\n");
    const path = "packages/website/package.json";
    const manifest = JSON.parse(readFileSync(join(repo.cwd, path), "utf8"));
    const version = manifest.version;
    manifest.version = "0.1.999";
    repo.write(path, JSON.stringify(manifest));
    const lock = readFileSync(join(repo.cwd, "bun.lock"), "utf8");
    const updated = lock.replace(
      `"name": "website",\n      "version": "${version}"`,
      '"name": "website",\n      "version": "0.1.999"',
    );
    expect(updated).not.toBe(lock);
    repo.write("bun.lock", updated);
    expect(repo.changed()).toEqual(["website#test"]);
  } finally {
    repo.close();
  }
});

// The iOS compile is an app-capacitor task, so the root manifest, which Turbo
// forces into every root task's hash, stays out of its key. app-capacitor's
// manifest stays in: it holds the check's command and Capacitor's sync hooks.
// Capacitor finds plugins through the package's locked dependencies.
test("the iOS compile keys on app-capacitor's manifest and plugins, not the root's", () => {
  const repo = cacheFixture();
  try {
    const read = (path: string) => readFileSync(join(repo.cwd, path), "utf8");
    const path = "packages/app-capacitor/package.json";
    const original = read(path);
    const manifest = JSON.parse(original) as Manifest;
    const rootManifest = JSON.parse(read("package.json")) as Manifest;
    rootManifest.scripts["fixture:root"] = "true";
    repo.write("package.json", JSON.stringify(rootManifest));
    const root = repo.changed();
    expect(root).toContain(android);
    expect(root).not.toContain(ios);

    const scripts = { ...manifest.scripts, "capacitor:sync:before": "true" };
    repo.write(path, JSON.stringify({ ...manifest, scripts }));
    expect(repo.changed()).toContain(ios);
    repo.write(path, original);
    expect(repo.changed()).not.toContain(ios);

    const plugin = manifest.dependencies["@capacitor/app"];
    const lock = read("bun.lock");
    const upgraded = lock
      .replaceAll(`"@capacitor/app": "${plugin}"`, '"@capacitor/app": "99.0.0"')
      .replaceAll(`"@capacitor/app@${plugin}"`, '"@capacitor/app@99.0.0"');
    expect(upgraded).not.toBe(lock);
    repo.write("bun.lock", upgraded);
    expect(repo.changed()).toContain(ios);
  } finally {
    repo.close();
  }
});

test.each([
  // Only the Android check builds and syncs the web bundle; the iOS compile
  // syncs a placeholder page, so web sources stay out of its hash.
  [
    "packages/ui/src/frame.tsx",
    ["app#test", "website#test", windows, android],
    [postgres, softReset, models, ios, coreNative],
  ],
  [
    "packages/api/src/route.ts",
    [
      "@tearleads/api#test",
      "app#test",
      "@tearleads/chaos-monkey#test",
      postgres,
    ],
    [windows, softReset, models, coreNative],
  ],
  [
    "packages/client-sdk/src/client.ts",
    ["@tearleads/client-sdk#test", postgres, windows, android],
    [softReset, models, ios, coreNative],
  ],
  [
    "packages/core/crates/tearleads-native/src/lib.rs",
    [coreNative, "@tearleads/core#build", windows],
    [coreWasm, coreEngineApp, coreEngineDev, softReset, models, ios],
  ],
  [
    "packages/core/crates/tearleads-engine/src/lib.rs",
    [
      coreEngineApp,
      coreEngineDev,
      coreNative,
      "@tearleads/core#build",
      windows,
    ],
    [coreWasm, softReset, models, ios, "website#test"],
  ],
  [
    "packages/core/crates/tearleads-wasm/src/lib.rs",
    [coreWasm, "@tearleads/core#build", windows],
    [coreEngineApp, coreEngineDev, coreNative, softReset, models, ios],
  ],
  [
    "packages/core/crates/tearleads-cli/src/main.rs",
    [],
    [...coreOutputs, softReset, models, ios, "website#test"],
  ],
  [
    "packages/core/scripts/checkOssBilling.ts",
    [],
    [...coreOutputs, softReset, models, ios, "website#test"],
  ],
  [
    "packages/core/scripts/buildNative.sh",
    [coreNative, "@tearleads/core#build", windows],
    [coreWasm, coreEngineApp, coreEngineDev, models, ios, "website#test"],
  ],
  [
    "packages/core/src/native.ts",
    [windows, "@tearleads/core#build"],
    [...coreBins, models, ios, "website#test"],
  ],
  [
    "packages/core/README.md",
    [],
    [...coreOutputs, models, ios, "website#test"],
  ],
  [
    "packages/core/src/native.test.ts",
    [],
    [...coreOutputs, models, ios, "website#test"],
  ],
  ["packages/app/src/index.tsx", [windows], [coreNative, models, postgres]],
  [
    "packages/app/src/index.test.tsx",
    ["app#test"],
    [windows, coreNative, models, postgres],
  ],
  // chaos-monkey runs bob-and-alice's harness from source. bob-and-alice has
  // no build script either, so its harness reaches chaos-monkey through
  // ^build, and its own scenarios do not.
  [
    "packages/bob-and-alice/src/harness/world.ts",
    ["@tearleads/bob-and-alice#test", "@tearleads/chaos-monkey#test"],
    ["@tearleads/api#test", "app#test", models],
  ],
  [
    "packages/bob-and-alice/src/scenarios/groupPaths.test.ts",
    ["@tearleads/bob-and-alice#test"],
    ["@tearleads/chaos-monkey#test", "@tearleads/api#test", "app#test"],
  ],
  // The scenario suites load the engine @tearleads/core builds into its
  // ignored pkg directory: a native library named by operating system, and
  // the WASM module a scenario file can opt into.
  ...[
    "packages/core/pkg/native/libtearleads_native.so",
    "packages/core/pkg/native/libtearleads_native.dylib",
    "packages/core/pkg/native/tearleads_native.dll",
    "packages/core/pkg/engine/tearleads_engine_wasm.wasm",
  ].map((path): [string, string[], string[]] => [
    path,
    ["@tearleads/bob-and-alice#test", "@tearleads/chaos-monkey#test"],
    [
      "@tearleads/core#build",
      ...coreBins,
      "@tearleads/api#test",
      postgres,
      models,
    ],
  ]),
  // Tests are no build or runtime input: dependents keep their passes, while
  // lanes that run the package's own test files still miss.
  [
    "packages/api/src/route.test.ts",
    ["@tearleads/api#test", postgres],
    ["app#test", "@tearleads/bob-and-alice#test"],
  ],
  [
    "packages/client-sdk/src/client.test.ts",
    ["@tearleads/client-sdk#test"],
    [
      "@tearleads/api#test",
      "app#test",
      "@tearleads/bob-and-alice#test",
      windows,
    ],
  ],
  // A refreshed timings table reshuffles only its own package's shards.
  [
    "packages/api/test-timings.json",
    ["@tearleads/api#test"],
    ["app#test", "@tearleads/bob-and-alice#test", postgres],
  ],
  [
    "packages/client-sdk/test-timings.json",
    ["@tearleads/client-sdk#test"],
    ["@tearleads/api#test", "app#test", "@tearleads/bob-and-alice#test"],
  ],
  [
    "packages/app/test-timings.json",
    ["app#test"],
    ["app-web#test", windows, ...native],
  ],
  [
    "packages/app-web/e2e-timings.json",
    ["app-web#test"],
    ["app#test", windows, ...native],
  ],
  [
    "packages/app-electrobun/scripts/monitor.test.ts",
    ["app-electrobun#test", windows],
    ["app#test", "app-web#test"],
  ],
  [
    "formal/tla/model/Model.tla",
    [models, negative],
    [postgres, windows, "website#test"],
  ],
  [
    "formal/lean/Tearleads/Access/PathAccess.lean",
    [],
    [models, negative, postgres, windows, "website#test"],
  ],
  ["scripts/protocol/tlcTools.ts", [models, negative], [postgres, windows]],
  [
    "scripts/checks/testPostgresConcurrency.sh",
    [postgres],
    [models, negative, windows],
  ],
  [
    "scripts/lib/withBuildInfoEnv.sh",
    [windows, "app-web#test", android],
    [postgres, models, negative, ios],
  ],
  [
    "scripts/lib/packageVersions.ts",
    ["app-web#test"],
    [postgres, models, negative],
  ],
  ["bunfig.toml", [windows, softReset], [models, negative]],
  ["test/preload.ts", [windows, softReset], [models, negative]],
  [
    "mise.lock",
    [
      models,
      negative,
      android,
      postgres,
      softReset,
      "@tearleads/core#build",
      ...coreBins,
    ],
    [windows, ios],
  ],
  [
    "scripts/deploy/softReset/softReset.ts",
    [softReset],
    [postgres, windows, models, ios, coreNative],
  ],
  [
    "packages/api-shared/drizzle/0000_greenfield_baseline.sql",
    [softReset],
    [windows, models, ios, coreNative],
  ],
  [
    "packages/core/crates/tearleads-client/src/schema/migrations_registry.rs",
    [softReset, coreNative, windows],
    [models, ios, "website#test"],
  ],
  [
    "packages/client-sdk/src/data/backup/backupConstants.ts",
    [softReset, "@tearleads/client-sdk#test"],
    [models, ios, coreNative],
  ],
  [
    "packages/api/scripts/diagnosticsBuild.ts",
    [softReset],
    [windows, models, ios, coreNative],
  ],
  [
    "packages/validators/src/operation/index.ts",
    [softReset],
    [models, ios, coreNative],
  ],
  [
    "terraform/scripts/run-postgres-stack.sh",
    [softReset],
    [postgres, windows, models, ios, coreNative],
  ],
  [
    "packages/app-capacitor/ios/App/App.swift",
    native,
    [postgres, windows, models],
  ],
  ["packages/app-capacitor/capacitor.config.ts", native, [postgres, windows]],
  ["scripts/checks/testNativePurchaseBridge.sh", native, [postgres, windows]],
  [
    ".github/workflows/native-purchase-bridges.yml",
    native,
    [postgres, windows],
  ],
  [
    ".github/workflows/windows-native.yml",
    [windows],
    [postgres, models, ...native, ...coreBins],
  ],
  [
    "packages/app-capacitor/src/index.tsx",
    ["app-capacitor#test", android],
    [postgres, windows, ios],
  ],
  [
    "packages/website/scripts/deployWebsite.sh",
    ["app-capacitor#test", "website#test"],
    [postgres, windows],
  ],
])(
  "cache inputs track %s and preserve unrelated passes",
  (path, required, unchanged) => {
    const repo = cacheFixture();
    try {
      repo.write(path, "changed fixture\n");
      const changed = repo.changed();
      for (const id of required) expect(changed).toContain(id);
      for (const id of unchanged) expect(changed).not.toContain(id);
    } finally {
      repo.close();
    }
  },
);

test.each([
  ["CI_POSTGRES_IMAGE", [postgres]],
  ["ImageVersion", [windows, ...native, coreNative]],
  ["RUSTFLAGS", [...coreBins]],
  ["TEARLEADS_CORE_REQUIRE_NATIVE", [coreNative]],
  ["TEARLEADS_CORE_USE_PREBUILT_WASM", [...coreBins]],
  ["DEVELOPER_DIR", [ios]],
  ["TLC_JAVA_RUNTIME", [models, negative]],
  // Shards share every input but the shard, so without it a passing shard's
  // entry would answer for the others.
  ["PROTOCOL_MODEL_SHARD", [models]],
])("cache inputs include %s", (name, required) => {
  const repo = cacheFixture();
  try {
    expect(repo.changed({ [name]: "different-runtime" })).toEqual(
      required.toSorted(),
    );
  } finally {
    repo.close();
  }
});

test.each([
  ["TEARLEADS_WASM_MAX_GZIP_BYTES", coreWasm],
  ["TEARLEADS_PAGE_WASM_MAX_GZIP_BYTES", coreWasm],
  ["TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES", coreEngineApp],
  ["TEARLEADS_DEV_ENGINE_WASM_MAX_GZIP_BYTES", coreEngineDev],
])("budget env %s invalidates only its core slice", (name, expected) => {
  const repo = cacheFixture();
  try {
    const changedBins = repo
      .changed({ [name]: "different-budget" })
      .filter((id) => (coreBins as readonly string[]).includes(id));
    expect(changedBins).toEqual([expected]);
  } finally {
    repo.close();
  }
});

test("core build slice inputs never exclude a crate in their Cargo dependency closure", async () => {
  type DepTable = Record<string, { path?: string } | string> | undefined;
  const coreRoot = `${import.meta.dir}/../../../packages/core`;
  const manifests = new Map<string, string[]>();
  const pathDeps = (table: DepTable) =>
    Object.entries(table ?? {})
      .filter(
        ([, spec]) => typeof spec === "object" && typeof spec.path === "string",
      )
      .map(([name]) => name);
  for (const path of new Bun.Glob("crates/*/Cargo.toml").scanSync(coreRoot)) {
    const parsed = Bun.TOML.parse(
      await Bun.file(join(coreRoot, path)).text(),
    ) as {
      package: { name: string };
      dependencies?: DepTable;
      "build-dependencies"?: DepTable;
      target?: Record<
        string,
        { dependencies?: DepTable; "build-dependencies"?: DepTable }
      >;
    };
    const localDeps = [
      ...pathDeps(parsed.dependencies),
      ...pathDeps(parsed["build-dependencies"]),
      ...Object.values(parsed.target ?? {}).flatMap((section) => [
        ...pathDeps(section.dependencies),
        ...pathDeps(section["build-dependencies"]),
      ]),
    ];
    manifests.set(parsed.package.name, localDeps);
  }
  const closure = (roots: readonly string[]) => {
    const seen = new Set<string>();
    const stack = [...roots];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || seen.has(current)) continue;
      expect(manifests.has(current), `manifest for ${current}`).toBe(true);
      seen.add(current);
      for (const dep of manifests.get(current) ?? []) stack.push(dep);
    }
    return seen;
  };
  const coreTurbo = (await Bun.file(join(coreRoot, "turbo.json")).json()) as {
    tasks: Record<string, { inputs?: string[] }>;
  };
  const sliceTargets: readonly [string, readonly string[]][] = [
    ["build:wasm", ["tearleads-wasm"]],
    ["build:engine-wasm:app", ["tearleads-engine-wasm"]],
    ["build:engine-wasm:dev", ["tearleads-engine-wasm"]],
    ["build:native", ["tearleads-native"]],
    ["build", ["tearleads-wasm", "tearleads-engine-wasm", "tearleads-native"]],
    [
      "runtime-sources",
      ["tearleads-wasm", "tearleads-engine-wasm", "tearleads-native"],
    ],
  ];
  for (const [task, roots] of sliceTargets) {
    const inputs = coreTurbo.tasks[task]?.inputs ?? [];
    const excluded = new Set(
      inputs
        .map((pattern) => /^!crates\/([^/]+)\//.exec(pattern)?.[1])
        .filter((name): name is string => Boolean(name)),
    );
    for (const crate of closure(roots)) {
      expect(excluded.has(crate), `${task} must not exclude ${crate}`).toBe(
        false,
      );
    }
  }
});

test("the Postgres cache identity matches the CI service image", async () => {
  const ci = Bun.YAML.parse(
    await Bun.file(
      `${import.meta.dir}/../../../.github/workflows/ci.yml`,
    ).text(),
  ) as {
    jobs: Record<
      string,
      {
        services: { postgres: { image: string } };
        steps: { env?: { CI_POSTGRES_IMAGE?: string } }[];
      }
    >;
  };
  const job = ci.jobs["postgres-concurrency"];
  expect(job).toBeDefined();
  const step = job?.steps.find(({ env }) => env?.CI_POSTGRES_IMAGE);
  expect(step?.env?.CI_POSTGRES_IMAGE).toBe(job?.services.postgres.image);
});
