import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { version as pdfjsVersion } from "pdfjs-dist/legacy/build/pdf.mjs";
import index from "../index.html";

const require = createRequire(import.meta.url);

// The SDK's SQLite worker files, built with the SDK.
function sqliteAsset(name: string) {
  return Bun.file(
    fileURLToPath(import.meta.resolve(`@tearleads/client-sdk/sqlite/${name}`)),
  );
}

const pdfWorker = Bun.file(
  new URL(
    "../../node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
    import.meta.url,
  ),
);
const pdfPackageSource = new URL(
  "../../node_modules/pdfjs-dist/",
  import.meta.url,
);
const pdfAssetRoutes: Record<string, Response> = {};
for (const directory of ["cmaps", "wasm", "standard_fonts"]) {
  const source = new URL(`${directory}/`, pdfPackageSource);
  for (const name of readdirSync(fileURLToPath(source))) {
    const file = Bun.file(new URL(name, source));
    pdfAssetRoutes[`/pdfjs/${pdfjsVersion}/${directory}/${name}`] =
      new Response(file, {
        headers: { "Content-Type": file.type || "application/octet-stream" },
      });
  }
}

const continuityGenesisRoot = dirname(
  require.resolve("@a2f0/continuity/genesis/manifest.json"),
);
const continuityManifest = Bun.file(
  join(continuityGenesisRoot, "manifest.json"),
);
const continuityAssetRoutes: Record<string, Response> = {
  "/continuity/manifest.json": new Response(continuityManifest, {
    headers: { "Content-Type": "application/json" },
  }),
};
for (const entry of readdirSync(join(continuityGenesisRoot, "tearleads"), {
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const file = Bun.file(join(continuityGenesisRoot, "tearleads", entry.name));
  continuityAssetRoutes[`/continuity/tearleads/${entry.name}`] = new Response(
    file,
    {
      headers: { "Content-Type": file.type || "application/octet-stream" },
    },
  );
}

export const coreRoutes = {
  ...pdfAssetRoutes,
  ...continuityAssetRoutes,
  "/worker.js": new Response(sqliteAsset("worker.js"), {
    headers: { "Content-Type": "application/javascript" },
  }),
  "/engine-worker.js": new Response(sqliteAsset("engine-worker.js"), {
    headers: { "Content-Type": "application/javascript" },
  }),
  "/sqlite3.wasm": new Response(sqliteAsset("sqlite3.wasm"), {
    headers: { "Content-Type": "application/wasm" },
  }),
  "/tearleads_engine_wasm.wasm": new Response(
    sqliteAsset("tearleads_engine_wasm.wasm"),
    {
      headers: { "Content-Type": "application/wasm" },
    },
  ),
  [`/pdfjs/${pdfjsVersion}/pdf.worker.js`]: new Response(pdfWorker, {
    headers: { "Content-Type": "application/javascript" },
  }),
};

export const devRoute = { "/*": index };
