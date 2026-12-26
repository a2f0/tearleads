import { copyFile, cp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { version as pdfjsVersion } from "pdfjs-dist/legacy/build/pdf.mjs";

const require = createRequire(import.meta.url);
const DEFAULT_DIST_URL = new URL("../dist/", import.meta.url);
const webAppManifestSource = new URL(
  "../public/manifest.webmanifest",
  import.meta.url,
);
const pdfWorkerSource = new URL(
  "../node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  import.meta.url,
);
const pdfPackageSource = new URL(
  "../node_modules/pdfjs-dist/",
  import.meta.url,
);
const pdfAssetDirectories = ["cmaps", "wasm", "standard_fonts"] as const;

function normalizeDirUrl(dirUrl: URL): URL {
  return dirUrl.pathname.endsWith("/")
    ? dirUrl
    : new URL(`${dirUrl.pathname}/`, dirUrl);
}

/**
 * Copies the pinned `@a2f0/continuity` dataset into `<dist>/continuity/` for
 * same-origin browser seeding on the demo variant only, keeping the regular
 * `app` bundle untouched.
 */
async function copyContinuityAssets(distUrl: URL): Promise<void> {
  const manifestSource = require.resolve(
    "@a2f0/continuity/genesis/manifest.json",
  );
  const genesisRoot = dirname(manifestSource);
  const targetDir = fileURLToPath(new URL("continuity/", distUrl));
  await mkdir(targetDir, { recursive: true });
  await copyFile(manifestSource, join(targetDir, "manifest.json"));
  await cp(join(genesisRoot, "tearleads"), join(targetDir, "tearleads"), {
    recursive: true,
  });
}

export async function buildStaticAssets(options?: {
  readonly distUrl?: URL | undefined;
  readonly variant?: string | undefined;
}): Promise<void> {
  const distDir = normalizeDirUrl(options?.distUrl ?? DEFAULT_DIST_URL);
  const variant = options?.variant ?? process.env.BUN_PUBLIC_APP_VARIANT;

  await mkdir(distDir, { recursive: true });

  // A real robots.txt, so crawlers do not get the single-page fallback's HTML.
  // Every tier serves the same rules: staging stays out of search through its
  // noindex tag and header, which a Disallow rule would hide from crawlers.
  await writeFile(
    fileURLToPath(new URL("robots.txt", distDir)),
    "User-agent: *\nAllow: /\n",
  );
  await copyFile(
    fileURLToPath(webAppManifestSource),
    fileURLToPath(new URL("manifest.webmanifest", distDir)),
  );

  // buildApp writes the engine itself, under a name of its own (engineAsset.ts).
  await copyFile(
    fileURLToPath(
      import.meta.resolve("@tearleads/client-sdk/sqlite/sqlite3-licenses.md"),
    ),
    fileURLToPath(new URL("sqlite3-licenses.md", distDir)),
  );
  await mkdir(new URL(`pdfjs/${pdfjsVersion}/`, distDir), { recursive: true });
  await copyFile(
    fileURLToPath(pdfWorkerSource),
    fileURLToPath(new URL(`pdfjs/${pdfjsVersion}/pdf.worker.js`, distDir)),
  );
  for (const directory of pdfAssetDirectories) {
    await cp(
      fileURLToPath(new URL(`${directory}/`, pdfPackageSource)),
      fileURLToPath(new URL(`pdfjs/${pdfjsVersion}/${directory}/`, distDir)),
      { recursive: true },
    );
  }

  if (variant === "demo") {
    await copyContinuityAssets(distDir);
  }
}

if (import.meta.main) {
  await buildStaticAssets();
}
