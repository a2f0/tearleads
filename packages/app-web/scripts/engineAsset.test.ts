import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareEngineAsset } from "./engineAsset";

const FILES = {
  "engine-worker.js": "worker",
  "sqlite3.wasm": "sqlite",
  "tearleads_engine_wasm.wasm": "engine",
};
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tearleads-engine-"));
  for (const [name, text] of Object.entries(FILES)) {
    await writeFile(join(dir, name), text);
  }
});

afterEach(() => rm(dir, { force: true, recursive: true }));

const prepare = () => prepareEngineAsset({ distDir: dir, sourceDir: dir });

test("writes the worker and its modules into one directory", async () => {
  const asset = await prepare();
  expect(asset.workerUrl).toMatch(/^\/engine\/[a-z0-9]+\/engine-worker\.js$/);
  const script = join(dir, "chunk-test.js");
  await writeFile(script, `start("${asset.workerUrl}")`);
  await asset.emitAndAssertBuildOutput([script]);
  for (const [name, text] of Object.entries(FILES)) {
    const url = new URL(name, `https://app.test${asset.workerUrl}`);
    expect(await Bun.file(join(dir, url.pathname)).text()).toBe(text);
  }
});

test.each(Object.keys(FILES))("a changed %s changes the name", async (name) => {
  const { workerUrl } = await prepare();
  expect((await prepare()).workerUrl).toBe(workerUrl);
  await writeFile(join(dir, name), "changed");
  expect((await prepare()).workerUrl).not.toBe(workerUrl);
});

test("refuses a build whose scripts start another engine", async () => {
  const script = join(dir, "chunk-test.js");
  await writeFile(script, 'start("/engine-worker.js")');
  const asset = await prepare();
  await expect(asset.emitAndAssertBuildOutput([script])).rejects.toThrow(
    "No script starts the engine from",
  );
});
