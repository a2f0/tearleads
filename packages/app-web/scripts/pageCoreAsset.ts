import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BunPlugin } from "bun";

const WEB_TRANSPORT_PATH = fileURLToPath(
  import.meta.resolve("../src/page-core/webCoreTransport.ts"),
);
/** Enough base64 to recognize the module if a script still carries it. */
const INLINE_SAMPLE_LENGTH = 512;

export interface PreparedPageCoreAsset {
  readonly assetUrl: string;
  readonly emitAndAssertBuildOutput: (
    outputPaths: readonly string[],
  ) => Promise<void>;
  readonly plugin: BunPlugin;
}

/**
 * Starts the download with the page instead of after the script has run. The
 * link has no `crossorigin`, to match `PAGE_CORE_REQUEST`; otherwise a browser
 * downloads the file twice.
 */
export function injectPageCorePreload(html: string, assetUrl: string): string {
  const link = `<link rel="preload" href="${assetUrl}" as="fetch" type="application/wasm" />`;
  const out = html.replace(/<\/head>/i, `${link}</head>`);
  if (out === html) throw new Error("No </head> found in index.html");
  return out;
}

/**
 * Serves the page's WebAssembly as a file of its own, named by its content.
 * The browser then downloads fewer bytes than it does for base64 in the
 * script, compiles while downloading, and keeps the file across deploys that
 * do not change it.
 */
export async function preparePageCoreAsset(params: {
  readonly distDir: string;
  readonly wasmPath: string;
}): Promise<PreparedPageCoreAsset> {
  const wasm = await readFile(params.wasmPath);
  const assetFilename = `tearleads-core-${Bun.hash(wasm).toString(36)}.wasm`;
  const assetUrl = `/${assetFilename}`;
  const inlineSample = wasm.toString("base64").slice(0, INLINE_SAMPLE_LENGTH);

  return {
    assetUrl,
    async emitAndAssertBuildOutput(outputPaths) {
      let referencesAsset = false;
      for (const path of outputPaths.filter((name) => name.endsWith(".js"))) {
        const source = await readFile(path, "utf8");
        if (source.includes(inlineSample)) {
          throw new Error(`The page core is still inlined in ${path}.`);
        }
        referencesAsset ||= source.includes(assetUrl);
      }
      if (!referencesAsset) {
        throw new Error(`No script loads the page core from ${assetUrl}.`);
      }
      await Bun.write(join(params.distDir, assetFilename), wasm);
      const indexHtml = Bun.file(join(params.distDir, "index.html"));
      await Bun.write(
        indexHtml,
        injectPageCorePreload(await indexHtml.text(), assetUrl),
      );
    },
    plugin: {
      name: "page-core-asset",
      setup(build) {
        build.onResolve({ filter: /^@tearleads\/core\/wasm$/u }, () => ({
          path: WEB_TRANSPORT_PATH,
        }));
      },
    },
  };
}
