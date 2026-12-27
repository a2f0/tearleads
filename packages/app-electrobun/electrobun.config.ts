import type { ElectrobunConfig } from "electrobun";
import {
  createMainProcessSentryDefine,
  createRendererEnvironmentDefines,
  sourceMapDirEnvName,
} from "./src/rendererEnvironment";

const {
  ELECTROBUN_RELEASE_TIER: releaseTier,
  [sourceMapDirEnvName]: sourceMapDir,
} = process.env;

const appName =
  process.platform === "darwin" && releaseTier === "staging"
    ? "TL Staging"
    : "Tearleads";
const keychainService =
  releaseTier === "staging"
    ? "com.tearleads.app.staging.local-keyring"
    : releaseTier === "production"
      ? "com.tearleads.app.local-keyring"
      : "com.tearleads.app.dev.local-keyring";
const showTestSystemWarning =
  releaseTier === "staging"
    ? "true"
    : releaseTier === "production"
      ? "false"
      : process.env.BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING;

export default {
  app: {
    name: appName,
    identifier: "com.tearleads.app",
    version: "0.0.1",
  },
  runtime: {
    exitOnLastWindowClosed: true,
  },
  build: {
    mac: {
      // macOS uses its built-in WKWebView.
      bundleCEF: false,
      defaultRenderer: "native",
      codesign: Boolean(releaseTier),
      notarize: Boolean(releaseTier),
      ...(releaseTier ? { icons: "build/release-icons/icon.iconset" } : {}),
      entitlements: {
        // Hutch also emits NSCameraUsageDescription for this entitlement.
        "com.apple.security.device.camera": true,
      },
    },
    artifactFolder: "build/artifacts",
    win: {
      // Pin Chromium to the app release, independently of the machine's
      // WebView2 installation and update cycle.
      bundleCEF: true,
      defaultRenderer: "cef",
    },
    linux: {
      ...(releaseTier ? { icon: "build/release-icons/icon.png" } : {}),
      // QEMU introduces threads before Chromium can fork its zygote. Launch
      // renderer processes directly in every Linux build so dev and release
      // applications behave consistently on native machines and in containers.
      chromiumFlags: { "no-zygote": true },
      // Bundle Chromium (CEF) on Linux for consistent desktop rendering and
      // IndexedDB/DevTools behavior across distributions.
      bundleCEF: true,
      defaultRenderer: "cef",
    },
    mainProcess: "bun",
    bun: {
      entrypoint: "src/bun/index.ts",
      define: {
        ...createMainProcessSentryDefine(process.env),
        TEARLEADS_ELECTROBUN_APP_NAME: JSON.stringify(appName),
        TEARLEADS_ELECTROBUN_KEYCHAIN_SERVICE: JSON.stringify(keychainService),
      },
      ...(sourceMapDir ? { sourcemap: "external" as const } : {}),
    },
    views: {
      mainview: {
        entrypoint: "src/renderer/index.html",
        // Hutch's bundler uses explicit defines for the existing public build
        // environment supplied by scripts/lib/withBuildInfoEnv.sh.
        define: createRendererEnvironmentDefines({
          ...process.env,
          BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING: showTestSystemWarning,
        }),
      },
    },
  },
  scripts: {
    postBuild: "scripts/postBuild.ts",
    postWrap: "scripts/postWrap.ts",
  },
  release: {
    baseUrl:
      releaseTier === "staging"
        ? "https://downloads-staging.tearleads.com"
        : "https://downloads.tearleads.com",
    generatePatch: false,
  },
} satisfies ElectrobunConfig;
