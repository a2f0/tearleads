import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { ciScopes } from "../ciPolicy";

const repoRoot = resolve(import.meta.dir, "../../..");

const none = {
  bindings: false,
  core: false,
  native: false,
  proofs: false,
  terraform: false,
};

const all = {
  bindings: true,
  core: true,
  native: true,
  proofs: true,
  terraform: true,
};

test("known reusable and standalone workflows trigger only their affected scopes", async () => {
  const alwaysOnOrStandalone = [
    ".github/workflows/lint-static.yml",
    ".github/workflows/protocol-models.yml",
    ".github/workflows/uncached-tests.yml",
    ".github/workflows/kani-and-fuzz.yml",
    ".github/workflows/cli-release.yml",
    ".github/workflows/client-sdk-publish.yml",
    ".github/workflows/windowing-publish.yml",
  ];
  const coreOnly = [
    ".github/workflows/core.yml",
    ".github/workflows/windows-native.yml",
    ".github/workflows/electrobun-windows.yml",
  ];
  for (const path of [
    ...alwaysOnOrStandalone,
    ".github/workflows/core-wasm.yml",
    ...coreOnly,
    ".github/workflows/core-bindings.yml",
    ".github/workflows/native-purchase-bridges.yml",
    ".github/workflows/terraform.yml",
  ]) {
    expect(await Bun.file(`${repoRoot}/${path}`).exists(), path).toBe(true);
  }
  for (const path of alwaysOnOrStandalone) {
    expect(ciScopes([path]), path).toEqual(none);
  }
  expect(ciScopes([".github/workflows/core-wasm.yml"])).toEqual({
    ...none,
    bindings: true,
    native: true,
  });
  for (const path of coreOnly) {
    expect(ciScopes([path]), path).toEqual({ ...none, core: true });
  }
  expect(ciScopes([".github/workflows/core-bindings.yml"])).toEqual({
    ...none,
    bindings: true,
  });
  expect(ciScopes([".github/workflows/native-purchase-bridges.yml"])).toEqual({
    ...none,
    native: true,
  });
  expect(ciScopes([".github/workflows/terraform.yml"])).toEqual({
    ...none,
    terraform: true,
  });
  expect(
    ciScopes([
      ".github/workflows/lint-static.yml",
      ".github/workflows/terraform.yml",
    ]),
  ).toEqual({ ...none, terraform: true });
});

test("ci.yml, composite actions, and unlisted workflows fail closed to all scopes", () => {
  for (const path of [
    ".github/workflows/ci.yml",
    ".github/workflows/future-lane.yml",
    ".github/actions/use-core-wasm/action.yml",
  ]) {
    expect(ciScopes([path]), path).toEqual(all);
  }
});

test("every conditional reusable workflow in ci.yml enables its own gate scope", async () => {
  const ci = Bun.YAML.parse(
    await Bun.file(`${repoRoot}/.github/workflows/ci.yml`).text(),
  ) as {
    jobs: Record<string, { needs?: string | string[]; uses?: string }>;
  };
  const gate = (await Bun.file(
    `${repoRoot}/scripts/checks/ciGate.json`,
  ).json()) as {
    conditional: { job: string; output: keyof typeof none }[];
  };
  for (const { job: jobName, output: scope } of gate.conditional) {
    const job = ci.jobs[jobName];
    expect(job, jobName).toBeDefined();
    if (!job) continue;
    const uses = job.uses?.replace(/^\.\//, "");
    if (!uses) continue;
    expect(ciScopes([uses])[scope], `${jobName} (${uses}) -> ${scope}`).toBe(
      true,
    );
    const needs = Array.isArray(job.needs)
      ? job.needs
      : job.needs
        ? [job.needs]
        : [];
    if (needs.includes("core-wasm")) {
      expect(
        ciScopes([".github/workflows/core-wasm.yml"])[scope],
        `core-wasm.yml -> ${jobName} (${scope})`,
      ).toBe(true);
    }
  }
});
