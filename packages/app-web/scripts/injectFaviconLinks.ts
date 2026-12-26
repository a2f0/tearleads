// Adds the favicon and web app manifest <link> tags to the built
// dist/index.html. They cannot live in src/index.html: Bun's HTML bundler
// resolves root-absolute asset paths such as /favicon.svg and
// /manifest.webmanifest at build time and fails, because those assets are
// emitted into dist/ afterwards by buildStaticAssets and the agent-tool
// `app-web` image target.
const HEAD_ASSET_LINKS = [
  '<link rel="icon" href="/favicon.ico" sizes="any" />',
  '<link rel="icon" href="/favicon.svg" type="image/svg+xml" />',
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />',
  '<link rel="manifest" href="/manifest.webmanifest" />',
] as const;

export function injectFaviconLinks(html: string): string {
  const missing = HEAD_ASSET_LINKS.filter((tag) => !html.includes(tag));
  if (missing.length === 0) return html;
  const out = html.replace(/<\/head>/i, `${missing.join("")}</head>`);
  if (out === html) throw new Error("No </head> found in index.html");
  return out;
}

if (import.meta.main) {
  const indexHtml = Bun.file(new URL("../dist/index.html", import.meta.url));
  if (!(await indexHtml.exists())) {
    throw new Error("dist/index.html not found; run the bundle build first.");
  }
  await Bun.write(indexHtml, injectFaviconLinks(await indexHtml.text()));
  console.log("Injected favicon and manifest links into dist/index.html");
}
