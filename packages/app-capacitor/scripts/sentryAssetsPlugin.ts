import { basename } from "node:path";
import type { Plugin } from "vite";
// Vite loads this config chain natively, requiring explicit TypeScript extensions.
import { isNativeSentryAssetPath } from "../src/diagnostics/sentryConfig.ts";
import { identitySourceMap } from "./identitySourceMap.ts";

const ROLLDOWN_RUNTIME_MODULE = "\0rolldown/runtime.js";

// This packaged manifest is the exact allowlist of generated JavaScript paths.
// A filename pattern alone could mistake an entity ID in a URL for a code asset.
export function sentryAssetsPlugin(config: {
  dsn?: string | undefined;
  commit?: string | undefined;
  platform?: string | undefined;
  environment?: string | undefined;
}): Plugin {
  return {
    name: "sentry-assets",
    generateBundle(_options, bundle) {
      if (!config.dsn) return;
      const paths = Object.values(bundle)
        .filter((output) => output.type === "chunk")
        .map((output) => `/${output.fileName}`);
      if (!paths.length || !paths.every(isNativeSentryAssetPath)) {
        this.error(
          "Native Sentry assets must use the packaged /assets/*.js layout",
        );
      }
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk" || output.map) continue;
        // Rolldown maps no chunk that holds only its runtime helpers, a
        // virtual module without a source, and Sentry's upload then reports
        // the chunk's map missing. Map it onto itself. Any other chunk without
        // a map would leave its frames unreadable in Sentry, so it fails.
        if (output.moduleIds.join() !== ROLLDOWN_RUNTIME_MODULE) {
          this.error(
            `Native Sentry asset ${output.fileName} has no source map`,
          );
        }
        this.emitFile({
          type: "asset",
          fileName: `${output.fileName}.map`,
          source: JSON.stringify(
            identitySourceMap(
              output.code,
              basename(output.fileName),
              "rolldown/runtime.js",
            ),
          ),
        });
      }
      this.emitFile({
        type: "asset",
        fileName: "sentry-assets.json",
        source: JSON.stringify({
          commit: config.commit,
          platform: config.platform,
          environment: config.environment,
          paths,
        }),
      });
    },
  };
}
