import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { discoverScenarios, selectScenarios } from "./discover";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

test("discovers scenario test files recursively in lexical order and skips helpers", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "scenarios-discover-"));
  directories.push(root);
  const dir = resolve(root, "src/scenarios");
  const orgDir = resolve(dir, "organizations");
  await mkdir(orgDir, { recursive: true });
  await writeFile(resolve(dir, "rotationHistory.test.ts"), "");
  await writeFile(resolve(dir, "baselineGroup.testUtils.ts"), "");
  await writeFile(resolve(orgDir, "adminsGroupRevoke.test.ts"), "");
  await writeFile(resolve(orgDir, "organizationHelper.testUtils.ts"), "");

  const scenarios = await discoverScenarios(root);
  expect(scenarios).toEqual([
    {
      name: "adminsGroupRevoke",
      file: "src/scenarios/organizations/adminsGroupRevoke.test.ts",
    },
    {
      name: "rotationHistory",
      file: "src/scenarios/rotationHistory.test.ts",
    },
  ]);
  expect(selectScenarios(scenarios, ["adminsGroupRevoke"])).toEqual([
    {
      name: "adminsGroupRevoke",
      file: "src/scenarios/organizations/adminsGroupRevoke.test.ts",
    },
  ]);
});

test("selectScenarios filters case-insensitively and rejects unmatched filters", () => {
  const rotations = {
    name: "manyRotations",
    file: "src/scenarios/manyRotations.test.ts",
  };
  const list = [
    rotations,
    {
      name: "multiLinkDocument",
      file: "src/scenarios/multiLinkDocument.test.ts",
    },
  ];
  expect(selectScenarios(list, [])).toEqual(list);
  expect(selectScenarios(list, ["ROTATION"])).toEqual([rotations]);
  expect(() => selectScenarios(list, ["missing"])).toThrow(
    /No scenario matches "missing"/u,
  );
});
