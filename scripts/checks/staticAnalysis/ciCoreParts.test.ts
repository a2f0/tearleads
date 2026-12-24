import { expect, test } from "bun:test";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../..");

/** The commands of every part of the core workflow. */
async function coreCommands(): Promise<string[]> {
  const workflow = Bun.YAML.parse(
    await Bun.file(`${repoRoot}/.github/workflows/core.yml`).text(),
  ) as {
    jobs: {
      core: {
        strategy: {
          "fail-fast": boolean;
          matrix: { include: { run: string }[] };
        };
        steps: { name: string; run?: string }[];
      };
    };
  };
  const { strategy, steps } = workflow.jobs.core;
  expect(strategy["fail-fast"]).toBe(false);
  // Written apart so the literal is not mistaken for a template placeholder.
  expect(steps.at(-1)?.run).toBe("$" + "{{ matrix.run }}");
  return strategy.matrix.include.flatMap(({ run }) => run.trim().split("\n"));
}

test("the parts of the core workflow together test every crate", async () => {
  const commands = await coreCommands();
  const { scripts } = (await Bun.file(
    `${repoRoot}/packages/core/package.json`,
  ).json()) as { scripts: Record<string, string> };
  // One part leaves out exactly what another one runs.
  expect(scripts["test:rust"]).toBe("cargo test --workspace");
  expect(scripts["test:rust:engine"]).toBe("cargo test -p tearleads-engine");
  expect(scripts["test:rust:others"]).toBe(
    "cargo test --workspace --exclude tearleads-engine",
  );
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
