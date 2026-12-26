import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildStaticAssets } from "./buildStaticAssets";
import { injectFaviconLinks } from "./injectFaviconLinks";

interface ImageTargetOutput {
  readonly path: string;
  readonly size?: number;
}

interface AgentToolImageConfig {
  readonly images: {
    readonly targets: {
      readonly "app-web": {
        readonly outputs: ReadonlyArray<ImageTargetOutput>;
      };
    };
  };
}

interface WebAppManifest {
  readonly background_color: string;
  readonly description: string;
  readonly display: string;
  readonly icons: ReadonlyArray<{
    readonly purpose: string;
    readonly sizes: string;
    readonly src: string;
    readonly type: string;
  }>;
  readonly name: string;
  readonly scope: string;
  readonly short_name: string;
  readonly start_url: string;
  readonly theme_color: string;
}

async function readAppWebImageOutputs(): Promise<
  ReadonlyMap<string, ImageTargetOutput>
> {
  const configText = await readFile(
    new URL("../../../agent-tool.json", import.meta.url),
    "utf8",
  );
  const config: AgentToolImageConfig = JSON.parse(configText);
  return new Map(
    config.images.targets["app-web"].outputs.map((output) => [
      `/${output.path}`,
      output,
    ]),
  );
}

test("built manifest.webmanifest is valid and references configured app-web icons", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "tearleads-manifest-"));
  const distDir = join(tempRoot, "dist");
  const distUrl = pathToFileURL(`${distDir}/`);
  try {
    await buildStaticAssets({ distUrl, variant: "app" });
    const raw = await readFile(join(distDir, "manifest.webmanifest"), "utf8");
    const manifest: WebAppManifest = JSON.parse(raw);

    expect(manifest.name).toBe("Tearleads");
    expect(manifest.short_name).toBe("Tearleads");
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.background_color).toBe("#f7f8f5");
    expect(manifest.theme_color).toBe("#333333");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    const builtIcons = await readAppWebImageOutputs();
    for (const icon of manifest.icons) {
      const output = builtIcons.get(icon.src);
      expect(output).toBeDefined();
      if (icon.type === "image/png") {
        expect(output?.size).toBeDefined();
        expect(icon.sizes).toBe(`${output?.size}x${output?.size}`);
      } else if (icon.type === "image/svg+xml") {
        expect(icon.sizes).toBe("any");
      }
    }
  } finally {
    await rm(tempRoot, { force: true, recursive: true });
  }
});

test("index.html includes theme-color metadata and injected manifest and icon links", async () => {
  const sourceHtml = await readFile(
    new URL("../src/index.html", import.meta.url),
    "utf8",
  );
  expect(sourceHtml).toContain(
    '<meta name="color-scheme" content="light dark" />',
  );
  expect(sourceHtml).toMatch(
    /<meta\s+name="theme-color"\s+content="#333333"\s+media="\(prefers-color-scheme: light\)"\s*\/>/u,
  );
  expect(sourceHtml).toMatch(
    /<meta\s+name="theme-color"\s+content="#161616"\s+media="\(prefers-color-scheme: dark\)"\s*\/>/u,
  );

  const builtHtml = injectFaviconLinks(sourceHtml);
  expect(builtHtml).toContain(
    '<link rel="manifest" href="/manifest.webmanifest" />',
  );
  const builtIcons = await readAppWebImageOutputs();
  for (const href of [
    "/favicon.ico",
    "/favicon.svg",
    "/apple-touch-icon.png",
  ]) {
    expect(builtHtml).toContain(`href="${href}"`);
    expect(builtIcons.has(href)).toBe(true);
  }
});
