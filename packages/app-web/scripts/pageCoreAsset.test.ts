import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePageCoreAsset } from "./pageCoreAsset";

const wasm = new Uint8Array(1_024).map((_, index) => (index * 31) % 251);
let distDir = "";

beforeEach(async () => {
  distDir = await mkdtemp(join(tmpdir(), "tearleads-page-core-"));
  await writeFile(join(distDir, "core.wasm"), wasm);
  await writeFile(
    join(distDir, "index.html"),
    "<html><head><title>T</title></head><body></body></html>",
  );
});

afterEach(() => rm(distDir, { force: true, recursive: true }));

async function emit(script: (assetUrl: string) => string) {
  const asset = await preparePageCoreAsset({
    distDir,
    wasmPath: join(distDir, "core.wasm"),
  });
  const scriptPath = join(distDir, "chunk-test.js");
  await writeFile(scriptPath, script(asset.assetUrl));
  await asset.emitAndAssertBuildOutput([scriptPath]);
  return asset.assetUrl;
}

test("writes the page core under its content hash and preloads it", async () => {
  const assetUrl = await emit((url) => `load(${JSON.stringify(url)})`);
  expect(assetUrl).toMatch(/^\/tearleads-core-[a-z0-9]+\.wasm$/);
  expect(await Bun.file(join(distDir, assetUrl)).bytes()).toEqual(wasm);
  expect(await Bun.file(join(distDir, "index.html")).text()).toBe(
    `<html><head><title>T</title><link rel="preload" href="${assetUrl}" as="fetch" type="application/wasm" /></head><body></body></html>`,
  );
});

test("refuses a script that still carries the module or never loads the file", async () => {
  const inlined = Buffer.from(wasm).toString("base64");
  await expect(emit((url) => `load("${url}", "${inlined}")`)).rejects.toThrow(
    "The page core is still inlined in",
  );
  await expect(emit(() => "nothing()")).rejects.toThrow(
    "No script loads the page core from",
  );
});
