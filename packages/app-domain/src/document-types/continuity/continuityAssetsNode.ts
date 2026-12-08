import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  type ContinuityAssets,
  loadContinuityAssetsFromReader,
} from "./continuityAssets";

const require = createRequire(import.meta.url);

/**
 * Node/Bun filesystem loader for the pinned `@a2f0/continuity` dataset. Kept
 * outside `continuity/index.ts` so browser bundles importing
 * `@tearleads/app-domain/continuity` never pull in Node builtins.
 */
export function loadContinuityAssets(
  seedPath = require.resolve("@a2f0/continuity/genesis/tearleads/seed.json"),
): Promise<ContinuityAssets> {
  const root = dirname(dirname(seedPath));
  return loadContinuityAssetsFromReader(async (relativePath) => {
    const bytes = await readFile(join(root, relativePath));
    return new Uint8Array(bytes);
  });
}
