import { realpathSync } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";

export interface PreparedBundledIconsAsset {
  readonly assetFilename: string;
  readonly assetUrl: string;
  readonly emitAndAssertBuildOutput: (
    outputPaths: readonly string[],
  ) => Promise<void>;
  readonly plugin: BunPlugin;
}

function extractSampleIconPath(jsonText: string): string {
  const parsed: unknown = JSON.parse(jsonText);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Bundled icon catalog JSON must be a non-empty array.");
  }
  let longestPath = "";
  for (const entry of parsed) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 4 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string" ||
      typeof entry[2] !== "string" ||
      typeof entry[3] !== "string"
    ) {
      throw new Error("Bundled icon catalog JSON contains an invalid tuple.");
    }
    if (entry[2].length > longestPath.length) {
      longestPath = entry[2];
    }
  }
  if (longestPath.length === 0) {
    throw new Error("Bundled icon catalog JSON has no path geometry.");
  }
  return longestPath;
}

// Keep app-web's single JavaScript entry (required by Sentry's strict frame
// filter) free of the ~1.3 MB Phosphor path catalog by serving it as an
// immutable content-hashed JSON asset that the service worker precaches offline.
export async function prepareBundledIconsAsset(params: {
  readonly distDir: string;
  readonly iconsJsonPath: string;
  readonly iconsModulePath: string;
}): Promise<PreparedBundledIconsAsset> {
  const jsonText = await readFile(params.iconsJsonPath, "utf8");
  const samplePath = extractSampleIconPath(jsonText);
  const hash = Bun.hash(jsonText).toString(36);
  const assetFilename = `bundled-icons-${hash}.json`;
  const assetUrl = `/${assetFilename}`;
  const expectedModulePath = await realpath(params.iconsModulePath).catch(() =>
    resolve(params.iconsModulePath),
  );

  let intercepted = false;
  const plugin: BunPlugin = {
    name: "bundled-icons-asset",
    setup(build) {
      build.onLoad({ filter: /generatedBundledIcons\.ts$/u }, (args) => {
        let candidatePath: string;
        try {
          candidatePath = realpathSync(args.path);
        } catch {
          candidatePath = resolve(args.path);
        }
        if (candidatePath !== expectedModulePath) {
          return undefined;
        }
        intercepted = true;
        return {
          contents: [
            "export async function loadGeneratedBundledIcons() {",
            `  const response = await fetch(${JSON.stringify(assetUrl)});`,
            "  if (!response.ok) {",
            '    throw new Error("Failed to load bundled icons (" + response.status + ").");',
            "  }",
            "  const data = await response.json();",
            '  if (!Array.isArray(data)) throw new Error("Invalid bundled icons catalog.");',
            "  return data;",
            "}",
            "",
          ].join("\n"),
          loader: "ts",
        };
      });
    },
  };

  return {
    assetFilename,
    assetUrl,
    async emitAndAssertBuildOutput(outputPaths) {
      if (!intercepted) {
        throw new Error(
          "Bundled icons asset plugin did not intercept generatedBundledIcons.ts; refusing to inline icon catalog into app-web.",
        );
      }
      await mkdir(params.distDir, { recursive: true });
      const assetPath = join(params.distDir, assetFilename);
      await Bun.write(assetPath, jsonText);

      const jsOutputs = outputPaths.filter((path) => path.endsWith(".js"));
      let referencedAsset = false;
      for (const jsOutput of jsOutputs) {
        const source = await readFile(jsOutput, "utf8");
        if (source.includes(assetUrl)) {
          referencedAsset = true;
        }
        if (source.includes(samplePath)) {
          throw new Error(
            `Bundled icon catalog was unexpectedly inlined into ${jsOutput}.`,
          );
        }
      }
      if (!referencedAsset) {
        throw new Error(
          `Emitted app-web bundle does not reference ${assetUrl}.`,
        );
      }
    },
    plugin,
  };
}
