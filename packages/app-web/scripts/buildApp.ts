import { fileURLToPath } from "node:url";
import { engineKindOf } from "../src/servers/engineFile";
import { prepareBundledIconsAsset } from "./bundledIconsAsset";
import { prepareEngineAsset } from "./engineAsset";
import { preparePageCoreAsset } from "./pageCoreAsset";
import { assertSentryBuildOutput } from "./sentry/sentryBuild";

const appDir = new URL("../", import.meta.url);
const distDir = fileURLToPath(new URL("dist/", appDir));
const bundledIconsAsset = await prepareBundledIconsAsset({
  distDir,
  iconsJsonPath: fileURLToPath(
    new URL(
      "../../app/src/components/icons/generatedBundledIcons.json",
      import.meta.url,
    ),
  ),
  iconsModulePath: fileURLToPath(
    new URL(
      "../../app/src/components/icons/generatedBundledIcons.ts",
      import.meta.url,
    ),
  ),
});
const engineAsset = await prepareEngineAsset({
  distDir,
  engine: engineKindOf(process.env.BUN_PUBLIC_APP_VARIANT),
});
const pageCoreAsset = await preparePageCoreAsset({
  distDir,
  wasmPath: fileURLToPath(
    import.meta.resolve("@tearleads/core/pkg/page/tearleads_page_wasm_bg.wasm"),
  ),
});

const result = await Bun.build({
  entrypoints: [fileURLToPath(new URL("src/index.html", appDir))],
  outdir: distDir,
  sourcemap: "linked",
  target: "browser",
  minify: true,
  // Bun defaults to browsers from 2023. Keep in step with bunfig.toml and the
  // desktop renderer.
  cssTarget: ["chrome80", "firefox78", "safari14"],
  env: "BUN_PUBLIC_*",
  define: {
    "process.env.BUN_PUBLIC_ENGINE_WORKER_URL": JSON.stringify(
      engineAsset.workerUrl,
    ),
    "process.env.BUN_PUBLIC_PAGE_CORE_URL": JSON.stringify(
      pageCoreAsset.assetUrl,
    ),
  },
  publicPath: "/",
  plugins: [bundledIconsAsset.plugin, pageCoreAsset.plugin],
});

if (!result.success) {
  throw new AggregateError(result.logs, "Failed to build app-web.");
}

const outputPaths = result.outputs.map((output) => output.path);
await bundledIconsAsset.emitAndAssertBuildOutput(outputPaths);
await engineAsset.emitAndAssertBuildOutput(outputPaths);
await pageCoreAsset.emitAndAssertBuildOutput(outputPaths);

// Check the actual emitted entry. A naming or chunk-layout change must fail
// deployment rather than silently disable the browser's strict frame filter.
assertSentryBuildOutput(
  {
    dsn: process.env.BUN_PUBLIC_SENTRY_DSN,
    environment: process.env.BUN_PUBLIC_SENTRY_ENVIRONMENT,
    commit: process.env.BUN_PUBLIC_SENTRY_COMMIT,
    variant: process.env.BUN_PUBLIC_APP_VARIANT,
  },
  distDir,
  outputPaths,
);
