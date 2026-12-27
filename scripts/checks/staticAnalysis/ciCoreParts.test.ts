import { expect, test } from "bun:test";
import { dirname, relative, resolve } from "node:path";
import {
  buildUnifiedCargoBuildArgs,
  RUST_LIVE_API_SUITES,
  resolveRustLiveApiExecutables,
} from "../../testing/rustLiveApiSuites";
import { ciScopes } from "../ciPolicy";

const repoRoot = resolve(import.meta.dir, "../../..");

interface CorePart {
  cache: string;
  "restore-only"?: boolean;
  run: string;
}

async function coreParts(): Promise<CorePart[]> {
  const workflow = Bun.YAML.parse(
    await Bun.file(`${repoRoot}/.github/workflows/core.yml`).text(),
  ) as {
    jobs: {
      core: {
        strategy: {
          "fail-fast": boolean;
          matrix: { include: CorePart[] };
        };
        steps: { name: string; run?: string }[];
      };
    };
  };
  const { strategy, steps } = workflow.jobs.core;
  expect(strategy["fail-fast"]).toBe(false);
  // Written apart so the literal is not mistaken for a template placeholder.
  expect(steps.at(-1)?.run).toBe("$" + "{{ matrix.run }}");
  return strategy.matrix.include;
}

test("one part of the core workflow saves each cache", async () => {
  const parts = await coreParts();
  const saved = parts.filter((part) => !part["restore-only"]);
  expect(saved.map(({ cache }) => cache).sort()).toEqual(
    [...new Set(parts.map(({ cache }) => cache))].sort(),
  );
});

test("the parts of the core workflow together test every crate", async () => {
  const commands = (await coreParts()).flatMap(({ run }) =>
    run.trim().split("\n"),
  );
  const { scripts } = (await Bun.file(
    `${repoRoot}/packages/core/package.json`,
  ).json()) as { scripts: Record<string, string> };
  // One part leaves out exactly what the split parts run.
  expect(scripts).toMatchObject({
    "test:rust":
      "cargo test --workspace && cargo test -p tearleads-wasm --features page-only",
    "test:rust:engine": "cargo test -p tearleads-engine",
    "test:rust:engine-wasm":
      "cargo test -p tearleads-engine-wasm --features dev-services",
    "test:rust:others":
      "cargo test --workspace --exclude tearleads-engine --exclude tearleads-engine-wasm && cargo test -p tearleads-wasm --features page-only",
  });
  for (const script of [
    "lint:rust",
    "lint:rust:deny",
    "lint:proto",
    "lint:proto:fresh",
    "check:oss-proto",
    "lint:native-abi:fresh",
    "test:rust:engine",
    "test:rust:engine-wasm",
    "test:rust:others",
    "check:oss-billing engine-tests",
    "check:oss-billing engine-wasm-tests",
    "check:oss-billing other-tests",
    "check:oss-billing artifacts",
  ]) {
    expect(commands).toContain(`bun run --cwd packages/core ${script}`);
  }
});

/** The core is built once, by core-wasm. */
test("one job tests the bindings and the live API on the core that CI built", async () => {
  const read = async (name: string) =>
    Bun.YAML.parse(
      await Bun.file(`${repoRoot}/.github/workflows/${name}`).text(),
    ) as {
      jobs: Record<
        string,
        {
          needs?: string | string[];
          steps?: {
            run?: string;
            uses?: string;
            with?: { "shared-key"?: string; "save-if"?: boolean };
          }[];
          with?: { core_wasm_artifact?: string };
        }
      >;
    };
  const { "core-bindings": caller } = (await read("ci.yml")).jobs;
  expect(caller?.needs).toContain("core-wasm");
  expect(caller?.with?.core_wasm_artifact).toBe("tearleads-core-wasm");
  const { test: job } = (await read("core-bindings.yml")).jobs;
  const steps = (job?.steps ?? []).map(({ run, uses }) => run ?? uses);
  const rustCache = (job?.steps ?? []).find(({ uses }) =>
    uses?.startsWith("Swatinem/rust-cache@"),
  );
  expect(rustCache?.with?.["shared-key"]).toBe("core-bindings-test");
  expect(rustCache?.with?.["save-if"]).toBeUndefined();
  const restored = steps.indexOf("./.github/actions/use-core-wasm");
  expect(restored).toBeGreaterThan(-1);
  for (const command of [
    "bun run --cwd packages/core test:ts",
    "bun run test:rust-live-api",
  ]) {
    expect(steps.indexOf(command), command).toBeGreaterThan(restored);
  }
  const { build } = (await read("core-wasm.yml")).jobs;
  expect(build?.steps?.map(({ run }) => run)).toContain(
    "bunx --no-install turbo run build --filter=@tearleads/core",
  );
});

/** Some files outside packages/core are read by its Rust code. */
test("a change to a file that a Rust crate reads runs the core's jobs", async () => {
  const crates = `${repoRoot}/packages/core/crates`;
  const outside = new Set<string>();
  for (const path of new Bun.Glob("**/*.rs").scanSync(crates)) {
    const source = await Bun.file(`${crates}/${path}`).text();
    for (const [, up = "", file = ""] of source.matchAll(
      /"((?:\.\.\/)+)([\w./-]+)"/g,
    )) {
      // `include_str!` starts at the source file, and a joined path at the crate.
      const [crate = ""] = path.split("/");
      for (const from of [dirname(path), crate]) {
        const found = resolve(crates, from, up, file);
        if (found.startsWith(`${repoRoot}/packages/core/`)) continue;
        if (await Bun.file(found).exists()) {
          outside.add(relative(repoRoot, found));
        }
      }
    }
  }
  expect(outside.size).toBeGreaterThan(0);
  for (const path of outside) {
    expect(ciScopes([path]).core, path).toBe(true);
  }
});

test("runRustLiveApiParity compiles all live-API Rust targets in one Cargo invocation", () => {
  expect(buildUnifiedCargoBuildArgs()).toEqual([
    "cargo",
    "test",
    "--manifest-path",
    "packages/core/Cargo.toml",
    "--no-run",
    "--message-format=json-render-diagnostics",
    "-p",
    "tearleads-native",
    "-p",
    "tearleads-host",
    "-p",
    "tearleads-cli",
    "--test",
    "conformance_live_api",
    "--test",
    "live_api_parity",
    "--test",
    "live_api_cli",
    "--bin",
    "tearleads",
  ]);

  const artifact = (
    pkg: string,
    name: string,
    kind: string,
    isTest: boolean,
    executable: string | null,
  ) =>
    JSON.stringify({
      reason: "compiler-artifact",
      manifest_path: `/repo/packages/core/crates/${pkg}/Cargo.toml`,
      executable,
      profile: { test: isTest },
      target: { name, kind: [kind] },
    });

  // Deliberately emit in reverse order, include non-test bin + non-JSON lines,
  // and verify executables return in RUST_LIVE_API_SUITES order.
  const stdout = [
    "non-json progress line",
    artifact(
      "tearleads-cli",
      "tearleads",
      "bin",
      false,
      "/target/debug/tearleads",
    ),
    artifact(
      "tearleads-cli",
      "tearleads",
      "bin",
      true,
      "/target/debug/deps/tearleads-bin-test",
    ),
    artifact(
      "tearleads-cli",
      "live_api_cli",
      "test",
      true,
      "/target/debug/deps/live_api_cli-test",
    ),
    artifact(
      "tearleads-host",
      "live_api_parity",
      "test",
      true,
      "/target/debug/deps/live_api_parity-test",
    ),
    artifact(
      "tearleads-native",
      "conformance_live_api",
      "test",
      true,
      "/target/debug/deps/conformance_live_api-test",
    ),
  ].join("\n");

  expect(
    resolveRustLiveApiExecutables(stdout).map(({ suite, executable }) => [
      suite.pkg,
      suite.targetName,
      executable,
    ]),
  ).toEqual([
    [
      "tearleads-native",
      "conformance_live_api",
      "/target/debug/deps/conformance_live_api-test",
    ],
    [
      "tearleads-host",
      "live_api_parity",
      "/target/debug/deps/live_api_parity-test",
    ],
    ["tearleads-cli", "live_api_cli", "/target/debug/deps/live_api_cli-test"],
    ["tearleads-cli", "tearleads", "/target/debug/deps/tearleads-bin-test"],
  ]);

  expect(() =>
    resolveRustLiveApiExecutables(
      artifact(
        "tearleads-cli",
        "tearleads",
        "bin",
        false,
        "/target/debug/tearleads",
      ),
      RUST_LIVE_API_SUITES,
    ),
  ).toThrow("tearleads-native (--test conformance_live_api)");
});
