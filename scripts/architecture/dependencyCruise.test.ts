import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import dependencyCruiserConfig from "../../dependency-cruiser.config";
import { cruiseDependencies, requireNode } from "./dependencyCruise";
import { createDependencyCruiserOptions } from "./dependencyCruiserConfig";

let fixture = "";
beforeAll(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), "tearleads-cruise-")));
  for (const [file, source] of Object.entries({
    "package.json": '{"private":true}',
    "scripts/tool.js": "export {};",
    "src/allowed.ts": "export interface Allowed { value: number }",
    "src/broken.ts": 'import "./missing";',
    "src/private.ts": "export interface Private { value: number }",
    "src/typeOnly.ts": 'export type Leak = import("./private").Private[];',
  })) {
    await Bun.write(join(fixture, file), source);
  }
});
afterAll(() => rm(fixture, { recursive: true, force: true }));

async function writeExecutable(name: string, command: string) {
  const path = join(fixture, name);
  await Bun.write(path, `#!/bin/sh\n${command}\n`);
  await chmod(path, 0o755);
  return path;
}

function cruiseFixture(entryPoint: string, node?: string) {
  const { tsConfig: _, ...options } = createDependencyCruiserOptions();
  return cruiseDependencies(
    [entryPoint],
    {
      ...options,
      baseDir: fixture,
      ruleSet: {
        forbidden: [
          ...dependencyCruiserConfig.forbidden.filter(
            ({ name }) => name === "not-to-unresolvable",
          ),
          {
            name: "private-is-private",
            severity: "error",
            from: {},
            to: { path: "^src/private" },
          },
        ],
      },
      validate: true,
    },
    node,
  );
}

test("violations include unresolvable imports and type-only edges", async () => {
  const { graph, report } = await cruiseFixture("src");
  expect(
    graph.summary.violations.map(({ from, rule, to }) => [rule.name, from, to]),
  ).toEqual([
    ["not-to-unresolvable", "src/broken.ts", "./missing"],
    ["private-is-private", "src/typeOnly.ts", "src/private.ts"],
  ]);
  expect(report.exitCode).toBe(2);
}, 60_000);

test("a cruise without TypeScript modules fails", async () => {
  await expect(cruiseFixture("scripts")).rejects.toThrow(
    "found no TypeScript modules in scripts",
  );
}, 60_000);

test("a cruise without a usable TypeScript fails", async () => {
  const hook = join(fixture, "hideTypeScript.mjs");
  await Bun.write(
    hook,
    `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    if (/^typescript(\\/|$)/.test(specifier)) throw new Error("hidden");
    return next(specifier, context);
  },
});`,
  );
  const node = await writeExecutable(
    "node-without-typescript",
    `exec "${await requireNode()}" --import "${hook}" "$@"`,
  );
  await expect(cruiseFixture("src", node)).rejects.toThrow(
    "cannot read .ts files: it found no usable TypeScript",
  );
}, 60_000);

test("Node must be present and no older than .nvmrc", async () => {
  const oldNode = await writeExecutable("old-node", "echo 22.0.0");
  expect(await requireNode()).toBe(Bun.which("node") ?? "");
  await expect(requireNode(null)).rejects.toThrow(
    /\.nvmrc.*no Node was found on PATH/,
  );
  // `bun run` can stand in for a missing Node.
  await expect(requireNode(process.execPath)).rejects.toThrow(
    /\.nvmrc.*no Node was found on PATH/,
  );
  await expect(requireNode(oldNode)).rejects.toThrow(/\.nvmrc.*is 22\.0\.0/);
  const brokenNode = await writeExecutable(
    "broken-node",
    "echo 'no version set' >&2; exit 1",
  );
  await expect(requireNode(brokenNode)).rejects.toThrow(
    /\.nvmrc.*did not start:\nno version set/,
  );
}, 60_000);
