import { expect, test } from "bun:test";
import { resolve } from "node:path";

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
  // One part leaves out exactly what another one runs.
  expect(scripts).toMatchObject({
    "test:rust": "cargo test --workspace",
    "test:rust:engine": "cargo test -p tearleads-engine",
    "test:rust:others": "cargo test --workspace --exclude tearleads-engine",
  });
  for (const script of [
    "lint:rust",
    "lint:rust:deny",
    "lint:proto",
    "lint:proto:fresh",
    "check:oss-proto",
    "lint:native-abi:fresh",
    "test:rust:engine",
    "test:rust:others",
    "build",
    "test:ts",
    "check:oss-billing engine-tests",
    "check:oss-billing other-tests",
    "check:oss-billing artifacts",
  ]) {
    expect(commands).toContain(`bun run --cwd packages/core ${script}`);
  }
  expect(commands).toContain("bun run test:rust-live-api");
});
