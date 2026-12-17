import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const apiAdapter = join(root, "packages/api-shared/src/adapters/postgres.ts");

// Preloaded ahead of the root preload, so its hook runs after that one's.
const probe = `import { afterAll } from "bun:test";
afterAll(() => {
  const ran = Symbol.for("tearleads.apiTestCleanupPromise") in globalThis;
  console.log("api cleanup ran: " + ran);
});
`;

/** Runs one test file from the repository root, under the root preload. */
async function runUnderRootPreload(imports: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "tearleads-test-preload-"));
  try {
    const probePath = join(directory, "probe.ts");
    const testPath = join(directory, "fixture.test.ts");
    await Bun.write(probePath, probe);
    await Bun.write(
      testPath,
      `import { test } from "bun:test";\n${imports}\ntest("fixture", () => {});\n`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--preload",
        probePath,
        "--preload",
        "./test/preload.ts",
        testPath,
      ],
      { cwd: root, stderr: "pipe", stdout: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    return stdout;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

test("a run that loads no API code skips the API cleanup", async () => {
  expect(await runUnderRootPreload("")).toContain("api cleanup ran: false");
}, 30_000);

test("a run that loads an API adapter closes it", async () => {
  const output = await runUnderRootPreload(
    `import ${JSON.stringify(apiAdapter)};`,
  );
  expect(output).toContain("api cleanup ran: true");
}, 30_000);
