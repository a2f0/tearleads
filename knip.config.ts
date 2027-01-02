import type { KnipConfig } from "knip";

const strictConfigDefaults = {
  treatConfigHintsAsErrors: true,
  // Types used in exported signatures must remain nameable in declaration emit.
  ignoreExportsUsedInFile: { interface: true, type: true },
} as const;

const rootToolingWorkspace = {
  entry: [],
  project: [],
  ignoreDependencies: ["@commitlint/cli", "lint-staged"],
  ignoreBinaries: ["pwsh", "shellcheck", "tokei"],
};

const apiOperatorScripts = [
  "scripts/blobGc.ts",
  "scripts/ensureTransparencyLog.ts",
  "scripts/exportTransparencyManifest.ts",
  "scripts/stripeSeatSync.ts",
  "scripts/workerDefines.ts",
] as const;

const baseConfig = {
  ...strictConfigDefaults,
  workspaces: {
    ".": rootToolingWorkspace,
    "packages/diagnostics": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts"],
    },
    "packages/api": {
      // Knip's Bun plugin discovers `test/preload.ts` via `bunfig.toml`. The
      // Wrangler alias targets (Loro and the driver stubs), the deploy-time
      // define printer, and the standalone operator scripts are not package
      // scripts, so they must be declared explicitly; the Worker entry comes
      // from wrangler.jsonc.
      entry: [
        "src/worker/core/index.ts",
        "src/worker/loro/index.ts",
        "src/worker/stubs/*.ts",
        "src/**/*.test.ts",
        "test/slow/**/*.test.ts",
        // Spawned Node harness and its local-only control Worker.
        "test/helpers/hibernatingWorkerChild.ts",
        "test/helpers/hibernationControlWorker.ts",
        // Spawned live Hono + PGlite + WebSocket parity server for Rust host tests.
        "test/helpers/rustLiveApiParityServer.ts",
        ...apiOperatorScripts,
      ],
      project: ["src/**/*.ts", "scripts/**/*.ts", "test/**/*.ts"],
    },
    "packages/api-client": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts", "test/**/*.ts"],
    },
    "packages/api-cli": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts", "scripts/**/*.ts"],
    },
    "packages/api-shared": {
      // The teardown helper is run by terraform/scripts/drop-postgres-owned.sh.
      entry: ["src/**/*.test.ts", "scripts/dropOwnedObjects.ts"],
      project: ["src/**/*.ts", "scripts/**/*.ts"],
    },
    "packages/app": {
      entry: ["src/**/*.test.{ts,tsx}"],
      project: ["scripts/**/*.ts", "src/**/*.{ts,tsx}", "test/**/*.{ts,tsx}"],
      includeEntryExports: true,
    },
    "packages/app-domain": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts"],
    },
    "packages/app-web": {
      // The environment wrapper hides these build/server entrypoints from
      // package.json script discovery.
      entry: [
        "scripts/buildApp.ts",
        "src/index.tsx",
        "src/servers/devServer.ts",
        // Knip 6.40 finds e2eServer.ts through Playwright's webServer.command.
        "e2e/**/*.spec.ts",
        // Bundled by the diagnostics browser test through a runtime path.
        "e2e/fixtures/diagnostics.ts",
        // Loaded by the SQLite cache fixture HTML on the E2E server.
        "e2e/fixtures/sqliteRuntime.ts",
        // Loaded by the co-located Rust engine fixture HTML on the E2E server.
        "e2e/fixtures/rustEngineWorkerFixture.ts",
        // Bundled dynamically by scripts/benchmark/benchmarkEngineWorkerServer.ts.
        "scripts/benchmark/benchClientEngine.ts",
        "screenshots/**/*.spec.ts",
        "videos/**/*.spec.ts",
      ],
      project: [
        "src/**/*.{ts,tsx}",
        "scripts/**/*.ts",
        "e2e/**/*.ts",
        "screenshots/**/*.ts",
        "videos/**/*.ts",
      ],
      playwright: {
        config: [
          "playwright.config.ts",
          "playwright.screenshots.config.ts",
          "playwright.videos.config.ts",
        ],
        entry: [
          "e2e/**/*.spec.ts",
          "screenshots/**/*.spec.ts",
          "videos/**/*.spec.ts",
        ],
      },
      // scripts/assembleVideo.ts invokes ffmpeg on PATH for local MP4 assembly.
      ignoreBinaries: ["ffmpeg"],
    },
    "packages/app-capacitor": {
      project: ["scripts/**/*.ts", "src/**/*.{ts,tsx}"],
    },
    "packages/app-electrobun": {
      entry: [
        "electrobun.config.ts",
        "hutch.config.ts",
        "scripts/packageElectrobunAssets.ts",
        // Hutch executes this hook before signing and creating installers.
        "scripts/postBuild.ts",
        "scripts/postWrap.ts",
        // postWrap invokes Bun to expand the macOS DMG payload.
        "scripts/prepareMacosDmg.ts",
        // Invoked by the local release wrappers after artifact verification.
        "scripts/publishMacosRelease.ts",
        "scripts/publishLinuxRelease.ts",
        // Uploads the Linux container's staged source maps before publishing.
        "scripts/uploadDeferredSourceMaps.ts",
        // Verifies the native Linux build before exporting its artifacts.
        "scripts/verifyLinuxArtifacts.ts",
        "scripts/verifyWindowsArtifacts.ts",
        "scripts/readWindowsUpdateHash.ts",
        "scripts/releaseWindows.ts",
        // Invoked by the native CEF persistence smoke-test harnesses.
        "scripts/probeCefPersistence.ts",
        // Selects diagnostics inherited by the build and its packaging hook.
        "scripts/withSentryReleaseEnv.ts",
        "src/bun/index.ts",
        "src/renderer/index.tsx",
      ],
      project: ["src/**/*.{ts,tsx}", "scripts/**/*.ts", "*.config.ts"],
      // scripts/sentry/sentryCliUpload.ts resolves the pinned platform binary through
      // this package by module resolution, never through a script or import.
      ignoreDependencies: ["@sentry/cli"],
    },
    "packages/bob-and-alice": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts", "test/**/*.ts"],
    },
    "packages/chaos-monkey": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts", "scripts/**/*.ts", "test/**/*.ts"],
    },
    "packages/client-sdk": {
      // Package exports point at dist, so list the source facades that feed the
      // build and public API contract explicitly.
      entry: [
        "src/index.ts",
        "src/engine-workflows/index.ts",
        "src/sqlite/index.ts",
        // Bundled into dist/sqlite/engine-worker.js by scripts/buildSqliteWorker.ts.
        "src/sqlite/engine-worker/engineWorkerEntrypoint.ts",
      ],
      project: ["src/**/*.ts", "test/**/*.ts"],
    },
    "packages/crypto": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts"],
    },
    "packages/encoding": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts"],
    },
    "packages/loro": {
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts"],
    },
    "packages/metrics": {
      entry: [
        "src/**/*.test.ts",
        "scripts/**/*.test.ts",
        // collectApiSurface.ts runs it by path inside historic checkouts.
        "scripts/probeApiRoutes.ts",
        // checkExternalFeed.sh / checkReviewsSummary.sh run these by path before builds and deploys.
        "scripts/validateExternalFeed.ts",
        "scripts/validateReviewsSummary.ts",
      ],
      project: ["src/**/*.ts", "scripts/**/*.ts"],
    },
    "packages/openapi-types": {
      project: ["src/**/*.ts"],
    },
    "packages/performance": {
      entry: [
        "src/**/*.test.ts",
        "src/database/worker.ts",
        "src/statements/capturePreload.ts",
        "src/statements/clientSqlPreload.ts",
        "src/canaries/payloadAuditPreload.ts",
        "src/scenarios/scenarioHttpPreload.ts",
      ],
      project: ["src/**/*.ts"],
    },
    "packages/ui": {
      project: ["src/**/*.{ts,tsx}"],
    },
    "packages/validators": {
      entry: ["src/**/*.test.ts"],
      project: ["scripts/**/*.ts", "src/**/*.ts"],
    },
    "packages/website": {
      entry: ["src/pages/**/*.{astro,ts}"],
      project: ["src/**/*.{astro,ts,tsx}", "scripts/**/*.ts"],
    },
    "packages/windowing": {
      entry: ["src/**/*.test.{ts,tsx}"],
      project: ["src/**/*.{ts,tsx}"],
    },
    "packages/witness": {
      entry: [
        "src/**/*.test.ts",
        "scripts/**/*.test.ts",
        "scripts/generateWitnessEnv.ts",
        "scripts/validateWitnessEnv.ts",
      ],
      project: ["src/**/*.ts", "scripts/**/*.ts"],
    },
    "packages/sqlite-instance": {
      entry: [],
      project: ["src/**/*.ts"],
    },
    "packages/sqlite-worker": {
      entry: ["tests/**/*.test.ts"],
      project: ["src/**/*.ts", "tests/**/*.ts"],
    },
    "packages/core": {
      // scripts/emitInlineWasm.ts is invoked by scripts/buildWasm.sh,
      // scripts/libfuzzerCorpus.ts by scripts/runLibfuzzer.sh,
      // scripts/validateTransparencyManifestEnv.ts by release/deploy scripts,
      // scripts/wasmBacktracePrinter.ts by scripts/buildEngineWasm.sh, and
      // scripts/wasmFunctionOrder.ts and scripts/wasmMemoryLayout.ts by both
      // WASM build scripts.
      entry: [
        "src/**/*.test.ts",
        "scripts/**/*.test.ts",
        "scripts/emitInlineWasm.ts",
        "scripts/libfuzzerCorpus.ts",
        "scripts/validateTransparencyManifestEnv.ts",
        "scripts/wasmBacktracePrinter.ts",
        "scripts/wasmFunctionOrder.ts",
        "scripts/wasmMemoryLayout.ts",
      ],
      project: ["src/**/*.ts", "scripts/**/*.ts"],
      ignore: ["src/generated/**"],
      ignoreBinaries: ["buf", "cargo-deny", "twiggy"],
    },
    "packages/test-utils": {
      // Public package exports plus the package's executable test entries.
      entry: ["src/**/*.test.ts"],
      project: ["src/**/*.ts"],
    },
  },
} satisfies KnipConfig;

// Production reachability starts at executable roots and public package exports.
// Test helpers remain checked by the default pass, without making test-only
// importers keep runtime implementation alive in this pass.
const productionProject = [
  "src/**/*.{ts,tsx}!",
  "!src/**/*.test.{ts,tsx}",
  "!src/**/*.testFixtures.{ts,tsx}",
  "!src/**/testFixtures.{ts,tsx}",
  "!src/**/testUtils.{ts,tsx}",
  "!src/**/*.testUtils.{ts,tsx}",
  "!src/**/*TestFixtures.{ts,tsx}",
  "!src/**/test/**",
  "!src/**/tests/**",
];

const productionConfig = {
  ...strictConfigDefaults,
  // The default pass checks exports, including intentional test seams. This
  // pass adds runtime file reachability without treating test seams as dead API.
  exclude: ["exports", "types", "enumMembers", "namespaceMembers"],
  workspaces: {
    ".": rootToolingWorkspace,
    "packages/api": {
      entry: [
        "src/index.ts!",
        "src/worker/core/index.ts!",
        "src/worker/loro/index.ts!",
        "src/worker/stubs/*.ts!",
        // Published by scripts/deployApiMaintenance.sh from its own config.
        "src/worker/maintenanceModeWorker.ts!",
        ...apiOperatorScripts.map((entry) => `${entry}!`),
      ],
      project: [
        ...productionProject,
        "!src/appTestRuntime.ts",
        "!src/adapters/signedMemoryBlobObjectStore.ts",
      ],
      ignoreDependencies: ["cloudflare"],
    },
    "packages/api-client": { project: productionProject },
    "packages/api-cli": {
      entry: ["src/index.ts!"],
      project: productionProject,
    },
    "packages/api-shared": {
      entry: ["scripts/dropOwnedObjects.ts!"],
      project: productionProject,
    },
    "packages/app": { project: productionProject },
    "packages/app-domain": { project: productionProject },
    "packages/app-web": {
      entry: [
        // The production build resolves @tearleads/core/wasm to this file.
        "src/page-core/webCoreTransport.ts!",
        "scripts/buildApp.ts!",
        "src/index.tsx!",
        "src/servers/devServer.ts!",
        "src/worker/missingAssetWorker.ts!",
      ],
      project: [...productionProject, "!src/servers/e2eServer.ts"],
    },
    "packages/app-capacitor": {
      entry: [
        "src/index.tsx!",
        "capacitor.config.ts!",
        "scripts/buildWorker.ts!",
      ],
      project: productionProject,
      ignoreDependencies: ["@capacitor/core"],
    },
    "packages/app-electrobun": {
      entry: [
        "electrobun.config.ts!",
        "src/bun/index.ts!",
        "src/renderer/index.tsx!",
      ],
      project: productionProject,
    },
    // Test-only: their harnesses are scenario support, never shipped.
    "packages/bob-and-alice": {
      project: [...productionProject, "!src/harness/**"],
    },
    "packages/chaos-monkey": {
      project: [...productionProject, "!src/harness/**"],
    },
    "packages/client-sdk": {
      // The manifest points at dist; these are its runtime source facades.
      entry: [
        "src/index.ts!",
        "src/engine-workflows/index.ts!",
        "src/sqlite/index.ts!",
        "src/sqlite/engine-worker/engineWorkerEntrypoint.ts!",
      ],
      project: productionProject,
    },
    "packages/crypto": { project: productionProject },
    "packages/diagnostics": { project: productionProject },
    "packages/encoding": { project: productionProject },
    "packages/loro": { project: productionProject },
    "packages/metrics": {
      entry: [
        "scripts/buildSite.ts!",
        "scripts/checkStabilizationGate.ts!",
        "scripts/collectApiSurface.ts!",
        "scripts/collectCodeHealth.ts!",
        "scripts/collectFormalMetrics.ts!",
        "scripts/collectLines.ts!",
        "scripts/collectNightlyProbes.ts!",
        "scripts/probeApiRoutes.ts!",
        "scripts/validateExternalFeed.ts!",
        "scripts/validateReviewsSummary.ts!",
      ],
      project: [
        ...productionProject,
        "scripts/**/*.ts!",
        "!scripts/**/*.test.ts",
      ],
    },
    "packages/openapi-types": { project: productionProject },
    "packages/performance": {
      entry: [
        "src/index.ts!",
        "src/seed.ts!",
        "src/database/index.ts!",
        "src/database/worker.ts!",
        "src/realtime/index.ts!",
        "src/realtime/contention/index.ts!",
        "src/realtime/routingBurst.ts!",
        "src/reload/index.ts!",
        "src/refresh/index.ts!",
        "src/hydration/index.ts!",
        "src/rotations/index.ts!",
        "src/baselines/index.ts!",
        "src/canaries/index.ts!",
        "src/scenarios/index.ts!",
        "src/statements/index.ts!",
        "src/plans/index.ts!",
        "src/inventory/index.ts!",
        "src/epoch/index.ts!",
        "src/rustCore/index.ts!",
        "src/engineWorker/index.ts!",
        "src/sweep/index.ts!",
        "src/statements/capturePreload.ts!",
        "src/statements/clientSqlPreload.ts!",
        "src/canaries/payloadAuditPreload.ts!",
        "src/scenarios/scenarioHttpPreload.ts!",
      ],
      project: productionProject,
    },
    "packages/ui": { project: productionProject },
    "packages/validators": {
      // OpenAPI generator implementation/output is checked by the default pass.
      project: [
        ...productionProject,
        "!src/operation/openapi/openApi.ts",
        "!src/operation/openapi/openApiComponents.ts",
        "!src/operation/openapi/openApiPresentation.ts",
        "!src/operation/openapi/openApiResponseMetadata.ts",
        "!src/operation/generatedOpenApi.ts",
        "!src/schemaDescriptions.ts",
        "!src/schemaDescriptions/**",
      ],
    },
    "packages/website": {
      // Knip reads astro.config.ts as plugin configuration rather than as a
      // production root, so list the build integration and Markdown plugin it
      // loads explicitly.
      entry: [
        "astro.config.ts!",
        "src/pages/**/*.{astro,ts}!",
        "src/docLinksPlugin.ts!",
        "src/seoIntegration.ts!",
      ],
      project: [
        "src/**/*.{astro,ts,tsx}!",
        "!src/**/*.test.ts",
        "!src/**/*.testUtils.ts",
      ],
      // Loaded only by astro.config.ts, which the production pass does not
      // trace (see above); docLinksPlugin.ts imports only a type.
      ignoreDependencies: [
        "@astrojs/markdown-satteri",
        "@astrojs/react",
        "react-dom",
      ],
    },
    "packages/sqlite-instance": { project: productionProject },
    "packages/sqlite-worker": { project: productionProject },
    "packages/core": {
      project: [...productionProject, "!src/generated/**"],
      ignoreBinaries: ["protoc-gen-es"],
    },
    "packages/test-utils": { project: productionProject },
    "packages/windowing": { project: productionProject },
    "packages/witness": {
      entry: [
        "src/index.ts!",
        "scripts/generateWitnessEnv.ts!",
        "scripts/validateWitnessEnv.ts!",
      ],
      project: [
        ...productionProject,
        "scripts/**/*.ts!",
        "!scripts/**/*.test.ts",
      ],
      ignoreDependencies: ["cloudflare"],
    },
  },
} satisfies KnipConfig;

export const knipWorkspacePaths = {
  base: Object.keys(baseConfig.workspaces).filter(
    (workspacePath) => workspacePath !== ".",
  ),
  production: Object.keys(productionConfig.workspaces).filter(
    (workspacePath) => workspacePath !== ".",
  ),
} as const;

export default ((options) =>
  options.production ? productionConfig : baseConfig) satisfies KnipConfig;
