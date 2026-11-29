import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareBundledIconsAsset } from "./bundledIconsAsset";

const SAMPLE_PATH =
  "M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm0,192a88,88,0,1,1,88-88A88.1,88.1,0,0,1,128,216Z";

async function createBuildFixture() {
  const root = await mkdtemp(join(tmpdir(), "tearleads-bundled-icons-asset-"));
  const srcDir = join(root, "src");
  const distDir = join(root, "dist");
  await mkdir(srcDir, { recursive: true });

  const iconsJsonPath = join(srcDir, "generatedBundledIcons.json");
  const iconsModulePath = join(srcDir, "generatedBundledIcons.ts");
  const entryPath = join(srcDir, "entry.ts");

  await writeFile(
    iconsJsonPath,
    JSON.stringify([["star", "Star", SAMPLE_PATH, SAMPLE_PATH]]),
  );
  await writeFile(
    iconsModulePath,
    `export const loadGeneratedBundledIcons = async () => [["star", "Star", ${JSON.stringify(SAMPLE_PATH)}, ${JSON.stringify(SAMPLE_PATH)}]];\n`,
  );
  await writeFile(
    entryPath,
    'export async function boot() { const m = await import("./generatedBundledIcons"); return m.loadGeneratedBundledIcons(); }\n',
  );

  return {
    cleanup: () => rm(root, { force: true, recursive: true }),
    distDir,
    entryPath,
    iconsJsonPath,
    iconsModulePath,
  };
}

test("prepareBundledIconsAsset externalizes the icon catalog to a hashed JSON asset while keeping a single JS output", async () => {
  const fixture = await createBuildFixture();
  try {
    const prepared = await prepareBundledIconsAsset({
      distDir: fixture.distDir,
      iconsJsonPath: fixture.iconsJsonPath,
      iconsModulePath: fixture.iconsModulePath,
    });
    const result = await Bun.build({
      entrypoints: [fixture.entryPath],
      minify: true,
      outdir: fixture.distDir,
      plugins: [prepared.plugin],
      target: "browser",
    });
    expect(result.success).toBe(true);

    const outputPaths = result.outputs.map((output) => output.path);
    const jsOutputs = outputPaths.filter((path) => path.endsWith(".js"));
    expect(jsOutputs).toHaveLength(1);

    await prepared.emitAndAssertBuildOutput(outputPaths);

    const emittedJson = await readFile(
      join(fixture.distDir, prepared.assetFilename),
      "utf8",
    );
    expect(JSON.parse(emittedJson)).toEqual([
      ["star", "Star", SAMPLE_PATH, SAMPLE_PATH],
    ]);

    const jsOutput = jsOutputs[0];
    if (!jsOutput) throw new Error("Expected a single emitted JS output.");
    const bundle = await readFile(jsOutput, "utf8");
    expect(bundle).toContain(prepared.assetUrl);
    expect(bundle).not.toContain(SAMPLE_PATH);
  } finally {
    await fixture.cleanup();
  }
});

test("emitAndAssertBuildOutput fails loudly if the plugin did not intercept the catalog module", async () => {
  const fixture = await createBuildFixture();
  try {
    const prepared = await prepareBundledIconsAsset({
      distDir: fixture.distDir,
      iconsJsonPath: fixture.iconsJsonPath,
      iconsModulePath: fixture.iconsModulePath,
    });
    await expect(prepared.emitAndAssertBuildOutput([])).rejects.toThrow(
      "did not intercept generatedBundledIcons.ts",
    );
  } finally {
    await fixture.cleanup();
  }
});
