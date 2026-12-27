import { expect, test } from "bun:test";
import { dirname, relative, resolve } from "node:path";
import { ciScopes } from "../ciPolicy";

const repoRoot = resolve(import.meta.dir, "../../..");

interface CorePart {
  cache: string;
  components?: string;
  "install-deps"?: boolean;
  mise?: string;
  name: string;
  "restore-only"?: boolean;
  run: string;
  targets?: string;
}

interface CoreStep {
  if?: string;
  name: string;
  run?: string;
  with?: { install_args?: string };
}

async function coreWorkflow(): Promise<{
  parts: CorePart[];
  steps: CoreStep[];
}> {
  const workflow = Bun.YAML.parse(
    await Bun.file(`${repoRoot}/.github/workflows/core.yml`).text(),
  ) as {
    jobs: {
      core: {
        strategy: {
          "fail-fast": boolean;
          matrix: { include: CorePart[] };
        };
        steps: CoreStep[];
      };
    };
  };
  const { strategy, steps } = workflow.jobs.core;
  expect(strategy["fail-fast"]).toBe(false);
  // Written apart so the literal is not mistaken for a template placeholder.
  expect(steps.at(-1)?.run).toBe("$" + "{{ matrix.run }}");
  return { parts: strategy.matrix.include, steps };
}

async function coreParts(): Promise<CorePart[]> {
  return (await coreWorkflow()).parts;
}

test("one part of the core workflow saves each cache", async () => {
  const parts = await coreParts();
  const saved = parts.filter((part) => !part["restore-only"]);
  expect(saved.map(({ cache }) => cache).sort()).toEqual(
    [...new Set(parts.map(({ cache }) => cache))].sort(),
  );
});

test("only lint and WASM core parts install extra toolchains or JS dependencies", async () => {
  const { parts, steps } = await coreWorkflow();
  const step = (name: string) => steps.find((entry) => entry.name === name);
  expect(step("Set up Rust and tooling")?.with?.install_args).toBe(
    "$" + "{{ matrix.mise || 'bun rust' }}",
  );
  expect(step("Ensure Rust targets")?.if).toBe("matrix.targets");
  expect(step("Ensure Rust lint components")?.if).toBe("matrix.components");
  expect(step("Install dependencies")?.if).toBe("matrix.install-deps");

  for (const part of parts) {
    if (part.name === "Lint Rust and Protobuf") {
      expect(part.mise).toBe(
        "bun rust aqua:bufbuild/buf aqua:EmbarkStudios/cargo-deny",
      );
      expect(part.targets).toBe("wasm32-unknown-unknown wasm32-wasip1");
      expect(part.components).toBe("clippy rustfmt");
      expect(part["install-deps"]).toBe(true);
    } else if (part.name === "Build and scan WASM without billing") {
      expect(part.mise).toBeUndefined();
      expect(part.targets).toBe("wasm32-unknown-unknown wasm32-wasip1");
      expect(part.components).toBeUndefined();
      expect(part["install-deps"]).toBeUndefined();
    } else {
      expect(part.mise, part.name).toBeUndefined();
      expect(part.targets, part.name).toBeUndefined();
      expect(part.components, part.name).toBeUndefined();
      expect(part["install-deps"], part.name).toBeUndefined();
    }
  }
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
    "test:rust:cli": "cargo test -p tearleads-cli",
    "test:rust:engine": "cargo test -p tearleads-engine",
    "test:rust:engine:other": "cargo test -p tearleads-engine -- --skip sync::",
    "test:rust:engine:sync": "cargo test -p tearleads-engine -- sync::",
    "test:rust:engine-wasm":
      "cargo test -p tearleads-engine-wasm --features dev-services",
    "test:rust:others":
      "cargo test --workspace --exclude tearleads-engine --exclude tearleads-engine-wasm --exclude tearleads-cli && cargo test -p tearleads-wasm --features page-only",
  });
  for (const script of [
    "lint:rust",
    "lint:rust:deny",
    "lint:proto",
    "lint:proto:fresh",
    "check:oss-proto",
    "lint:native-abi:fresh",
    "test:rust:cli",
    "test:rust:engine:sync",
    "test:rust:engine:other",
    "test:rust:engine-wasm",
    "test:rust:others",
    "check:oss-billing engine-sync-tests",
    "check:oss-billing engine-other-tests",
    "check:oss-billing engine-wasm-tests",
    "check:oss-billing cli-tests",
    "check:oss-billing other-tests",
    "check:oss-billing wasm-artifacts",
    "check:oss-billing native-artifact",
    "check:oss-billing cli-artifact",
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
  const { build } = (await read("core-wasm.yml")).jobs as {
    build?: {
      strategy?: {
        matrix?: { include?: { tasks: string; artifact: string }[] };
      };
      steps?: { run?: string }[];
    };
  };
  const matrixParts = build?.strategy?.matrix?.include ?? [];
  expect(
    matrixParts.flatMap(({ tasks }) => tasks.split(" ")).toSorted(),
  ).toEqual([
    "build:engine-wasm:app",
    "build:engine-wasm:dev",
    "build:native",
    "build:wasm",
  ]);
  expect(matrixParts.map(({ artifact }) => artifact).toSorted()).toEqual([
    "tearleads-core-wasm-app",
    "tearleads-core-wasm-dev",
    "tearleads-core-wasm-native",
  ]);
  expect(
    build?.steps?.some(({ run }) =>
      run?.includes(
        "bunx --no-install turbo run $CORE_TASKS --filter=@tearleads/core",
      ),
    ),
  ).toBe(true);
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
