import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "findNewVersion.sh");
const fixtures: string[] = [];
afterEach(() => {
  for (const directory of fixtures.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Runs the script for `manifest` with an npm that runs `npm`. */
function findNewVersion(manifest: string, npm: string) {
  const { PATH = "" } = process.env;
  const directory = mkdtempSync(join(tmpdir(), "findNewVersion-"));
  fixtures.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\n${npm}\n`);
  chmodSync(join(bin, "npm"), 0o755);
  const path = join(directory, "package.json");
  writeFileSync(path, manifest);
  const result = Bun.spawnSync(["sh", script, path], {
    env: { PATH: `${bin}:${PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, output: result.stdout.toString() };
}

const manifest = '{ "name": "@tearleads/example", "version": "1.2.3" }';

test("only the version that npm has as its latest needs no release", () => {
  for (const [npm, release] of [
    [
      '[ "$*" = "view @tearleads/example dist-tags.latest --@tearleads:registry=https://registry.npmjs.org/" ] && echo 1.2.3',
      false,
    ],
    ["echo 1.2.2", true],
    // An older one on main: the publish job says why it does not go out.
    ["echo 1.3.0", true],
    ["echo", true],
    ["echo 1.2.3; exit 1", true],
  ] as const) {
    expect(findNewVersion(manifest, npm), npm).toEqual({
      code: 0,
      output: `release=${release}\n`,
    });
  }
});

test("a package without a version stops the workflow", () => {
  const { code, output } = findNewVersion('{ "name": "x" }', "echo 1.2.3");
  expect(code).not.toBe(0);
  expect(output).toBe("");
});
