import { fileURLToPath } from "node:url";
import { hutchBuildTarget } from "./diagnostics/sentryTarget";

const publicEnvironmentNames = [
  "BUN_PUBLIC_API_BASE_URL",
  "BUN_PUBLIC_WS_URL",
  "BUN_PUBLIC_APP_VERSION",
  "BUN_PUBLIC_GIT_SHA",
  "BUN_PUBLIC_PACKAGE_VERSIONS",
  "BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING",
  "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON",
];

// Release diagnostics, selected per tier by scripts/withSentryReleaseEnv.ts from
// SENTRY_ELECTROBUN_STAGING_DSN / SENTRY_ELECTROBUN_PRODUCTION_DSN. Scoped to
// this target on purpose: a shell that already exported app-web's
// BUN_PUBLIC_SENTRY_DSN must not route desktop events into the web project.
const releaseDiagnosticsNames = [
  "BUN_PUBLIC_SENTRY_ELECTROBUN_COMMIT",
  "BUN_PUBLIC_SENTRY_ELECTROBUN_DSN",
  "BUN_PUBLIC_SENTRY_ELECTROBUN_ENVIRONMENT",
  "BUN_PUBLIC_SENTRY_ELECTROBUN_TARGET",
];

// A configured release build reports the target Hutch is building, never an
// inherited value, and stops for a target without its own dist. Every other
// build, an unset tier included, has none.
function releaseSentryTarget(
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const {
    NODE_ENV,
    BUN_PUBLIC_SENTRY_ELECTROBUN_COMMIT: commit,
    BUN_PUBLIC_SENTRY_ELECTROBUN_DSN: dsn,
    BUN_PUBLIC_SENTRY_ELECTROBUN_ENVIRONMENT: tier,
  } = environment;
  return NODE_ENV === "production" && dsn && tier && commit
    ? hutchBuildTarget(environment)
    : undefined;
}

function resolveShowTestSystemWarning(
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const {
    BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING: showWarning,
    ELECTROBUN_RELEASE_TIER: tier,
  } = environment;
  if (tier === "staging") return "true";
  if (tier === "production") return "false";
  return showWarning;
}

// Set only by scripts/withSentryReleaseEnv.ts for a release tier: where the
// packaging hook stages source maps outside the app.
export const sourceMapDirEnvName = "TEARLEADS_ELECTROBUN_SOURCEMAP_DIR";

export function createRendererEnvironmentDefines(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  // Only the release build sets NODE_ENV=production (see scripts/
  // buildElectrobun.sh), and it is the only path through the tier wrapper. The
  // dev server and Electrobun's own config read this process environment
  // directly, so without this gate a developer who had exported a desktop DSN
  // would ship their local session's errors to the release project.
  const { NODE_ENV } = environment;
  const release = NODE_ENV === "production";
  const values: Readonly<Record<string, string | undefined>> = {
    ...environment,
    BUN_PUBLIC_SENTRY_ELECTROBUN_TARGET: releaseSentryTarget(environment),
    BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING:
      resolveShowTestSystemWarning(environment),
  };
  return Object.fromEntries(
    [...publicEnvironmentNames, ...releaseDiagnosticsNames].map((name) => [
      `process.env.${name}`,
      release || !releaseDiagnosticsNames.includes(name)
        ? (JSON.stringify(values[name]) ?? "undefined")
        : "undefined",
    ]),
  );
}

const pageCoreWasmPlugin: Bun.BunPlugin = {
  name: "tearleads-page-core-wasm",
  setup(build) {
    build.onResolve({ filter: /^@tearleads\/core\/wasm$/u }, () => ({
      path: fileURLToPath(import.meta.resolve("@tearleads/core/page-wasm")),
    }));
  },
};

export function createRendererBuildConfig(
  environment: Readonly<Record<string, string | undefined>>,
  entrypoint: string,
): Bun.BuildConfig {
  return {
    // Keep in step with packages/app-web/scripts/buildApp.ts.
    cssTarget: ["chrome80", "firefox78", "safari14"],
    define: createRendererEnvironmentDefines(environment),
    entrypoints: [entrypoint],
    format: "esm",
    plugins: [pageCoreWasmPlugin],
    target: "browser",
  };
}

// Main-process diagnostics use a bare identifier rather than process.env: the
// Bun main process has a live environment, so a missing process.env define
// would silently read a developer's shell.
export function createMainProcessSentryDefine(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const {
    BUN_PUBLIC_SENTRY_ELECTROBUN_COMMIT: commit,
    BUN_PUBLIC_SENTRY_ELECTROBUN_DSN: dsn,
    BUN_PUBLIC_SENTRY_ELECTROBUN_ENVIRONMENT: tier,
  } = environment;
  const target = releaseSentryTarget(environment);
  return {
    TEARLEADS_ELECTROBUN_MAIN_SENTRY: target
      ? JSON.stringify({ commit, dsn, environment: tier, target })
      : "null",
  };
}
