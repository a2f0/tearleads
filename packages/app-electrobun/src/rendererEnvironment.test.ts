import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  createMainProcessSentryDefine,
  createRendererBuildConfig,
  createRendererEnvironmentDefines,
} from "./rendererEnvironment";

async function evaluateRendererEnvironment(
  environment: Record<string, string | undefined>,
) {
  const directory = await mkdtemp(join(tmpdir(), "renderer-environment-"));
  try {
    const entrypoint = join(directory, "renderer.ts");
    await writeFile(
      entrypoint,
      `globalThis.rendererEnvironment = {
        api: process.env.BUN_PUBLIC_API_BASE_URL ?? "http://localhost:3001",
        ws: process.env.BUN_PUBLIC_WS_URL,
        version: process.env.BUN_PUBLIC_APP_VERSION ?? "unknown",
        commit: process.env.BUN_PUBLIC_GIT_SHA ?? "unknown",
        packages: JSON.parse(process.env.BUN_PUBLIC_PACKAGE_VERSIONS ?? "{}"),
        showTestSystemWarning:
          process.env.BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING === "true",
        transparencyTrustManifestJson:
          process.env.BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON,
      };`,
    );
    const bundle = await Bun.build(
      createRendererBuildConfig(environment, entrypoint),
    );
    const [output] = bundle.outputs;
    if (!bundle.success || !output) throw new AggregateError(bundle.logs);
    // Exercise the packaged renderer config in a WebView-like realm with no
    // Node process global: a missing public define must fail at runtime.
    return runInNewContext(await output.text(), {});
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("an unset packaged desktop environment uses defaults without Node globals", async () => {
  expect(await evaluateRendererEnvironment({})).toEqual({
    api: "http://localhost:3001",
    ws: undefined,
    version: "unknown",
    commit: "unknown",
    packages: {},
    showTestSystemWarning: false,
    transparencyTrustManifestJson: undefined,
  });
});

test("packaged desktop build overrides remain literal strings in the browser", async () => {
  expect(
    await evaluateRendererEnvironment({
      BUN_PUBLIC_API_BASE_URL: "https://api.example.test",
      BUN_PUBLIC_WS_URL: "wss://api.example.test/events",
      BUN_PUBLIC_APP_VERSION: 'release-"quoted"',
      BUN_PUBLIC_GIT_SHA: "abcdef1",
      BUN_PUBLIC_PACKAGE_VERSIONS: '{"app":"0.2.3","app-electrobun":"0.0.4"}',
      BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING: "true",
      BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON:
        '{"version":1,"tier":"staging"}',
    }),
  ).toEqual({
    api: "https://api.example.test",
    ws: "wss://api.example.test/events",
    version: 'release-"quoted"',
    commit: "abcdef1",
    packages: { app: "0.2.3", "app-electrobun": "0.0.4" },
    showTestSystemWarning: true,
    transparencyTrustManifestJson: '{"version":1,"tier":"staging"}',
  });
});

test("desktop release tiers force the test-system warning on for staging and off for production", async () => {
  expect(
    (
      await evaluateRendererEnvironment({
        ELECTROBUN_RELEASE_TIER: "staging",
        BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING: "false",
      })
    ).showTestSystemWarning,
  ).toBe(true);
  expect(
    (
      await evaluateRendererEnvironment({
        ELECTROBUN_RELEASE_TIER: "production",
        BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING: "true",
      })
    ).showTestSystemWarning,
  ).toBe(false);
});

const sentryEnvironment = {
  BUN_PUBLIC_SENTRY_ELECTROBUN_COMMIT: "b".repeat(40),
  BUN_PUBLIC_SENTRY_ELECTROBUN_DSN: `https://${"a".repeat(32)}@o1.ingest.us.sentry.io/1`,
  BUN_PUBLIC_SENTRY_ELECTROBUN_ENVIRONMENT: "staging",
};
// What Hutch sets while evaluating electrobun.config.ts and running hooks.
const hutchLinux = { ELECTROBUN_OS: "linux", ELECTROBUN_ARCH: "x64" };

test("a dev build cannot inherit desktop Sentry values from the shell", () => {
  // The dev server and electrobun.config.ts read the ambient process
  // environment directly, never the release wrapper, so a developer who had
  // exported a desktop DSN would otherwise report their local session.
  const defines = createRendererEnvironmentDefines({
    ...sentryEnvironment,
    ...hutchLinux,
  });
  for (const name of [
    ...Object.keys(sentryEnvironment),
    "BUN_PUBLIC_SENTRY_ELECTROBUN_TARGET",
  ]) {
    expect(defines[`process.env.${name}`]).toBe("undefined");
  }
  expect(
    createRendererEnvironmentDefines({
      ...sentryEnvironment,
      NODE_ENV: "development",
    })["process.env.BUN_PUBLIC_SENTRY_ELECTROBUN_DSN"],
  ).toBe("undefined");
});

test("the shipped renderer build inlines the desktop Sentry configuration", () => {
  // scripts/packageElectrobunAssets.ts deletes Hutch's view output and rebuilds
  // the packaged renderer through createRendererBuildConfig, so this config —
  // not electrobun.config.ts's defines — is what actually ships. Stripping the
  // Sentry names here would leave desktop reporting permanently unreachable
  // while still looking wired.
  const release = {
    ...sentryEnvironment,
    ...hutchLinux,
    // An inherited value never replaces Hutch's own target.
    BUN_PUBLIC_SENTRY_ELECTROBUN_TARGET: "macos-arm64",
    NODE_ENV: "production",
  };
  const { define } = createRendererBuildConfig(release, "index.html");
  for (const [name, value] of Object.entries({
    ...sentryEnvironment,
    BUN_PUBLIC_SENTRY_ELECTROBUN_TARGET: "linux-x64",
  })) {
    expect(define?.[`process.env.${name}`]).toBe(JSON.stringify(value));
  }
  expect(createRendererEnvironmentDefines(release)).toMatchObject(define ?? {});
});

test("the main-process Sentry define is inlined only for a release build", () => {
  const release = {
    ...sentryEnvironment,
    ...hutchLinux,
    NODE_ENV: "production",
  };
  expect(createMainProcessSentryDefine(release)).toEqual({
    TEARLEADS_ELECTROBUN_MAIN_SENTRY: JSON.stringify({
      commit: sentryEnvironment.BUN_PUBLIC_SENTRY_ELECTROBUN_COMMIT,
      dsn: sentryEnvironment.BUN_PUBLIC_SENTRY_ELECTROBUN_DSN,
      environment: "staging",
      target: "linux-x64",
    }),
  });
  expect(createMainProcessSentryDefine(sentryEnvironment)).toEqual({
    TEARLEADS_ELECTROBUN_MAIN_SENTRY: "null",
  });
  expect(
    createMainProcessSentryDefine({
      ...release,
      BUN_PUBLIC_SENTRY_ELECTROBUN_DSN: undefined,
    }),
  ).toEqual({ TEARLEADS_ELECTROBUN_MAIN_SENTRY: "null" });
});

test("a release build for a target without its own dist stops, and any other build ignores the target", () => {
  const release = { ...sentryEnvironment, NODE_ENV: "production" };
  for (const hutch of [
    {},
    { ELECTROBUN_OS: "macos", ELECTROBUN_ARCH: "x64" },
    { ELECTROBUN_OS: "win", ELECTROBUN_ARCH: "arm64" },
  ]) {
    expect(() =>
      createMainProcessSentryDefine({ ...release, ...hutch }),
    ).toThrow(/Desktop Sentry releases support/);
    expect(() =>
      createRendererEnvironmentDefines({ ...release, ...hutch }),
    ).toThrow(/Desktop Sentry releases support/);
    // An unset tier (the wrapper drops every Sentry name) and a dev build stay
    // inert on any target.
    const local = { NODE_ENV: "production", ...hutch };
    expect(createMainProcessSentryDefine(local)).toEqual({
      TEARLEADS_ELECTROBUN_MAIN_SENTRY: "null",
    });
    expect(
      createRendererEnvironmentDefines({ ...sentryEnvironment, ...hutch })[
        "process.env.BUN_PUBLIC_SENTRY_ELECTROBUN_TARGET"
      ],
    ).toBe("undefined");
  }
});

test("Windows x64 releases define their own renderer and main-process target", () => {
  const release = {
    ...sentryEnvironment,
    NODE_ENV: "production",
    ELECTROBUN_OS: "win",
    ELECTROBUN_ARCH: "x64",
  };
  expect(
    createRendererEnvironmentDefines(release)[
      "process.env.BUN_PUBLIC_SENTRY_ELECTROBUN_TARGET"
    ],
  ).toBe(JSON.stringify("win-x64"));
  const { TEARLEADS_ELECTROBUN_MAIN_SENTRY: mainDefine } =
    createMainProcessSentryDefine(release);
  expect(JSON.parse(mainDefine ?? "null")).toMatchObject({
    target: "win-x64",
    environment: "staging",
  });
});

test("the renderer build resolves @tearleads/core/wasm to the slim page WASM", async () => {
  const directory = await mkdtemp(join(tmpdir(), "renderer-page-wasm-"));
  try {
    const entrypoint = join(directory, "renderer.ts");
    await writeFile(
      entrypoint,
      `import { defaultCoreTransport } from "@tearleads/core/wasm";
       export const version = defaultCoreTransport.coreVersion();`,
    );
    const config = createRendererBuildConfig({}, entrypoint);
    const bundle = await Bun.build({
      ...config,
      metafile: true,
    });
    expect(bundle.success).toBe(true);
    const inputs = Object.keys(bundle.metafile?.inputs ?? {}).map((input) =>
      resolve(input),
    );
    const expectedPageWasm = fileURLToPath(
      import.meta.resolve("@tearleads/core/page-wasm"),
    );
    const fullWasm = fileURLToPath(import.meta.resolve("@tearleads/core/wasm"));
    expect(inputs).toContain(expectedPageWasm);
    expect(inputs).not.toContain(fullWasm);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
