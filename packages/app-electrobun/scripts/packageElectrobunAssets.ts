import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeLibraryFileName } from "@tearleads/core/native";
import { loroWasmPlugin } from "@tearleads/loro/bun-plugin";
import { version as pdfjsVersion } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  createRendererBuildConfig,
  sourceMapDirEnvName,
} from "../src/rendererEnvironment";
import { findPackagedMainViewDir } from "./findPackagedMainViewDir";
import {
  hutchSourceMapIdentity,
  prepareSourceMapStaging,
  stageMainProcessSourceMap,
  stageRendererSourceMap,
  sweepSourceMaps,
} from "./sentrySourceMaps";

const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const pdfAssetDirectories = ["cmaps", "wasm", "standard_fonts"] as const;

async function buildRenderer(mainViewDir: string, sourceMapDir?: string) {
  // Emit HTML and its referenced chunks together, including Loro's embedded
  // WASM. Hutch's view output does not preserve Bun's HTML asset layout.
  await rm(mainViewDir, { recursive: true });
  await mkdir(mainViewDir, { recursive: true });
  const rendererBuild = await Bun.build({
    ...createRendererBuildConfig(
      process.env,
      fileURLToPath(new URL("../src/renderer/index.html", import.meta.url)),
    ),
    outdir: mainViewDir,
    publicPath: "/",
    plugins: [loroWasmPlugin],
    ...(sourceMapDir ? { sourcemap: "external" as const } : {}),
  });
  if (!rendererBuild.success) {
    throw new AggregateError(rendererBuild.logs, "Failed to build renderer");
  }
  if (sourceMapDir)
    await stageRendererSourceMap({
      mainViewDir,
      stagingDir: sourceMapDir,
      outputs: rendererBuild.outputs,
      repoRoot,
      packageRoot,
    });
}

async function packageMainView(mainViewDir: string, sourceMapDir?: string) {
  await buildRenderer(mainViewDir, sourceMapDir);

  // The SDK's SQLite and Rust engine worker files, at the root where the
  // renderer fallback looks.
  for (const asset of [
    "engine-worker.js",
    "worker.js",
    "sqlite3.wasm",
    "sqlite3-licenses.md",
    "tearleads_engine_wasm.wasm",
  ]) {
    await copyFile(
      fileURLToPath(
        import.meta.resolve(`@tearleads/client-sdk/sqlite/${asset}`),
      ),
      join(mainViewDir, asset),
    );
  }
  const pdfViewDir = join(mainViewDir, "pdfjs", pdfjsVersion);
  await mkdir(pdfViewDir, { recursive: true });
  await copyFile(
    fileURLToPath(
      new URL(
        "../node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
        import.meta.url,
      ),
    ),
    join(pdfViewDir, "pdf.worker.js"),
  );
  for (const directory of pdfAssetDirectories) {
    await cp(
      join(packageRoot, "node_modules/pdfjs-dist", directory),
      join(pdfViewDir, directory),
      { recursive: true },
    );
  }

  console.log(`Packaged Electrobun renderer assets: ${mainViewDir}`);
}

const prebuiltWasmEnvName = "TEARLEADS_CORE_USE_PREBUILT_WASM";

async function stageNativeLibrary(appDir: string): Promise<void> {
  const libName = nativeLibraryFileName();
  const sourcePath = join(repoRoot, "packages/core/pkg/native", libName);
  if (!existsSync(sourcePath)) {
    if (process.env[prebuiltWasmEnvName]) {
      console.log(
        `Skipping native Rust library staging under TEARLEADS_CORE_USE_PREBUILT_WASM (${libName} absent).`,
      );
      return;
    }
    throw new Error(
      `Missing native Rust library at ${sourcePath}. Run \`bun run --filter=@tearleads/core build:native\` or set TEARLEADS_CORE_USE_PREBUILT_WASM=1 for a worker-fallback build.`,
    );
  }
  const targetDir = join(appDir, "pkg/native");
  await mkdir(targetDir, { recursive: true });
  await copyFile(sourcePath, join(targetDir, libName));
  console.log(`Packaged native Rust library: ${join(targetDir, libName)}`);
}

async function packageElectrobunAssets(buildDir: string): Promise<void> {
  const {
    [sourceMapDirEnvName]: sourceMapDir,
    BUN_PUBLIC_SENTRY_ELECTROBUN_COMMIT: commit,
  } = process.env;
  let staged: string | undefined;
  let distDir: string | undefined;
  try {
    const mainViewDir = findPackagedMainViewDir(buildDir);
    const appDir = resolve(mainViewDir, "../..");
    if (sourceMapDir) {
      const { target, dist } = hutchSourceMapIdentity(process.env);
      await prepareSourceMapStaging({ stagingDir: sourceMapDir, buildDir });
      staged = sourceMapDir;
      distDir = join(sourceMapDir, dist);
      await stageMainProcessSourceMap({
        appDir,
        stagingDir: distDir,
        commit,
        target,
        repoRoot,
        packageRoot,
      });
    }
    await stageNativeLibrary(appDir);
    await packageMainView(mainViewDir, distDir);
  } catch (error) {
    // A failed hook leaves no staged source behind; only a directory this run
    // created is removed.
    if (staged) await rm(staged, { recursive: true, force: true });
    throw error;
  } finally {
    // No map may enter the signed app or its archives, including after a
    // failure.
    await sweepSourceMaps(buildDir);
  }
}

const buildDir = process.argv[2];
if (!buildDir) {
  throw new Error(
    "Usage: bun scripts/packageElectrobunAssets.ts <build-directory>",
  );
}

await packageElectrobunAssets(buildDir);
