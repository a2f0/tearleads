import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { version as pdfjsVersion } from "pdfjs-dist/legacy/build/pdf.mjs";
import index from "../index.html";
import { type EngineKind, engineFilePath } from "./engineFile";

const require = createRequire(import.meta.url);

const webAppManifest = Bun.file(
  new URL("../../public/manifest.webmanifest", import.meta.url),
);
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

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(",")
    .some((candidate) => candidate.trim().replace(/^W\//, "") === etag);
}

function compressedWasmRoute(file: ReturnType<typeof Bun.file>) {
  let cached: Promise<{
    readonly etag: string;
    readonly gzipped: Uint8Array<ArrayBuffer>;
  }> | null = null;
  const load = () => {
    cached ??= file.arrayBuffer().then((buffer) => {
      const raw = new Uint8Array(buffer);
      return {
        etag: `"${Bun.hash(raw).toString(16)}"`,
        gzipped: Bun.gzipSync(raw),
      };
    });
    return cached;
  };
  return async (request: Request): Promise<Response> => {
    const { etag, gzipped } = await load();
    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
      return new Response(null, {
        headers: {
          "Cache-Control": "no-cache",
          ETag: etag,
          Vary: "Accept-Encoding",
        },
        status: 304,
      });
    }
    if (request.headers.get("accept-encoding")?.includes("gzip")) {
      return new Response(gzipped, {
        headers: {
          "Cache-Control": "no-cache",
          "Content-Encoding": "gzip",
          "Content-Type": "application/wasm",
          ETag: etag,
          Vary: "Accept-Encoding",
        },
      });
    }
    return new Response(file, {
      headers: {
        "Cache-Control": "no-cache",
        "Content-Type": "application/wasm",
        ETag: etag,
        Vary: "Accept-Encoding",
      },
    });
  };
}

export function coreRoutes(engine: EngineKind) {
  const engineFile = (name: string) => Bun.file(engineFilePath(engine, name));
  return {
    ...pdfAssetRoutes,
    ...continuityAssetRoutes,
    "/engine-worker.js": new Response(engineFile("engine-worker.js"), {
      headers: { "Content-Type": "application/javascript" },
    }),
    "/manifest.webmanifest": new Response(webAppManifest, {
      headers: { "Content-Type": "application/manifest+json" },
    }),
    "/sqlite3.wasm": compressedWasmRoute(engineFile("sqlite3.wasm")),
    "/tearleads_engine_wasm.wasm": compressedWasmRoute(
      engineFile("tearleads_engine_wasm.wasm"),
    ),
    [`/pdfjs/${pdfjsVersion}/pdf.worker.js`]: new Response(pdfWorker, {
      headers: { "Content-Type": "application/javascript" },
    }),
  };
}

export const devRoute = { "/*": index };
