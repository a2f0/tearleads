import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { version as pdfjsVersion } from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildServiceWorker, listPrecacheFiles } from "./buildServiceWorker";

const pdfRoot = `/pdfjs/${pdfjsVersion}`;

async function createDistFixture(files: Record<string, string>): Promise<{
  cleanup: () => Promise<void>;
  distUrl: URL;
}> {
  const tempRoot = await mkdtemp(join(tmpdir(), "tearleads-sw-"));
  const distDir = join(tempRoot, "dist");
  await mkdir(distDir, { recursive: true });

  for (const [relativePath, contents] of Object.entries(files)) {
    const absolutePath = join(distDir, relativePath);
    await mkdir(join(absolutePath, ".."), { recursive: true });
    await writeFile(absolutePath, contents);
  }

  return {
    cleanup: () => rm(tempRoot, { force: true, recursive: true }),
    distUrl: pathToFileURL(`${distDir}/`),
  };
}

test("buildServiceWorker generates the offline precache contract", async () => {
  const { cleanup, distUrl } = await createDistFixture({
    "continuity/manifest.json": '{"files":[]}',
    "continuity/tearleads/avatar-rosa-reyes.png": "png",
    "continuity/tearleads/seed.json": "{}",
    "engine-worker.js": "rust engine worker",
    "index-abc123.css": "body{}",
    "index-abc123.js": "console.log('app');",
    "index-abc123.js.map": "{}",
    "index.html": '<div id="root"></div>',
    [`pdfjs/${pdfjsVersion}/pdf.worker.js`]: "pdf worker",
    [`pdfjs/${pdfjsVersion}/cmaps/UniJIS-UCS2-H.bcmap`]: "cmap",
    [`pdfjs/${pdfjsVersion}/standard_fonts/FoxitSerif.pfb`]: "font",
    [`pdfjs/${pdfjsVersion}/wasm/openjpeg.wasm`]: "decoder",
    "sqlite3.wasm": "sqlite wasm",
    "sw.js": "old worker",
    "tearleads-core-abc123.wasm": "page core",
    "tearleads_engine_wasm.wasm": "rust engine wasm",
  });

  try {
    expect(await listPrecacheFiles(distUrl)).toEqual([
      "/",
      "/engine-worker.js",
      "/index-abc123.css",
      "/index-abc123.js",
      `${pdfRoot}/cmaps/UniJIS-UCS2-H.bcmap`,
      `${pdfRoot}/pdf.worker.js`,
      `${pdfRoot}/standard_fonts/FoxitSerif.pfb`,
      `${pdfRoot}/wasm/openjpeg.wasm`,
      "/sqlite3.wasm",
      "/tearleads-core-abc123.wasm",
      "/tearleads_engine_wasm.wasm",
    ]);

    const result = await buildServiceWorker(
      new URL(distUrl.href.replace(/\/$/, "")),
    );
    const generatedSource = await Bun.file(new URL("sw.js", distUrl)).text();

    expect(result.cacheName).toStartWith("tearleads-app-web-");
    expect(generatedSource).toBe(result.serviceWorkerSource);
    expect(result.serviceWorkerSource).toContain(
      'const CACHE_PREFIX = "tearleads-app-web-";',
    );
    expect(result.serviceWorkerSource).toContain(
      "key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME",
    );
    expect(result.serviceWorkerSource).toContain('const APP_SHELL_URL = "/";');
    expect(result.serviceWorkerSource).toContain("self.skipWaiting();");
    expect(result.serviceWorkerSource).toContain("self.clients.claim()");
    expect(result.serviceWorkerSource).toContain(
      "url.origin !== self.location.origin",
    );
    expect(result.serviceWorkerSource).toContain('request.mode === "navigate"');
    expect(result.serviceWorkerSource).not.toContain("index-abc123.js.map");
    expect(result.serviceWorkerSource).not.toContain("/continuity/");
    expect(result.precacheUrls).toContain(
      `${pdfRoot}/cmaps/UniJIS-UCS2-H.bcmap`,
    );
    expect(() => new Function(result.serviceWorkerSource)).not.toThrow();
  } finally {
    await cleanup();
  }
});

test("buildServiceWorker fails when offline-critical assets are absent", async () => {
  const { cleanup, distUrl } = await createDistFixture({
    "index.html": '<div id="root"></div>',
  });

  try {
    await expect(buildServiceWorker(distUrl)).rejects.toThrow(
      `Service worker precache is missing /engine-worker.js and /sqlite3.wasm and /tearleads_engine_wasm.wasm and ${pdfRoot}/pdf.worker.js`,
    );
    await expect(buildServiceWorker(distUrl)).rejects.toThrow(
      " and /tearleads-core-*.wasm - run buildApp and buildStaticAssets first.",
    );
  } finally {
    await cleanup();
  }
});
