import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { withStagingNoindex } from "./seo";

async function readReadyUrl(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`Wrangler exited before listening: ${output}`);
      output += decoder.decode(value, { stream: true });
      const match = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match?.[1]) return match[1];
    }
  } finally {
    reader.releaseLock();
  }
}

for (const tier of ["staging", "prod"]) {
  test(`${tier} serves real asset rules with revalidating pages and versioned images`, async () => {
    const root = await mkdtemp(resolve(tmpdir(), "tearleads-asset-hosting-"));
    const website = resolve(import.meta.dir, "..");
    const assets = resolve(root, "assets");
    await mkdir(assets);
    // Staging builds add their noindex header (src/seoIntegration.ts).
    const headers = await Bun.file(resolve(website, "public/_headers")).text();
    await Bun.write(
      resolve(assets, "_headers"),
      tier === "staging" ? withStagingNoindex(headers) : headers,
    );
    await Bun.write(
      resolve(assets, "_redirects"),
      Bun.file(resolve(website, "public/_redirects")),
    );
    for (const [path, content] of [
      ["index.html", "<html>website fixture</html>"],
      ["features/index.html", "<html>feature fixture</html>"],
      ["screenshot-gallery/manifest.json", '{"entries":[]}'],
      ["screenshot-gallery/img/tablet/light/example.png", "image fixture"],
      ["_astro/app.abc123.js", "console.log('fixture')"],
      ["favicon.svg", "<svg />"],
      ["404.html", "<html>not found fixture</html>"],
    ]) {
      const file = resolve(assets, path);
      await mkdir(dirname(file), { recursive: true });
      await Bun.write(file, content);
    }
    const child = Bun.spawn(
      [
        resolve(website, "node_modules/.bin/wrangler"),
        "dev",
        "--config",
        resolve(website, "wrangler.jsonc"),
        "--env",
        tier,
        "--assets",
        assets,
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        "0",
        "--persist-to",
        resolve(root, "state"),
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          CI: "true",
          WRANGLER_SEND_METRICS: "false",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stderr = new Response(child.stderr).text();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const base = await Promise.race([
        readReadyUrl(child.stdout),
        child.exited.then(async (code) => {
          throw new Error(`Wrangler exited (${code}): ${await stderr}`);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Wrangler startup timed out")),
            20_000,
          );
        }),
      ]);
      for (const [path, status, policy] of [
        ["/", 200, "public, no-cache, must-revalidate"],
        ["/features/", 200, "public, no-cache, must-revalidate"],
        [
          "/screenshot-gallery/manifest.json",
          200,
          "public, no-cache, must-revalidate",
        ],
        [
          "/screenshot-gallery/img/tablet/light/example.png?v=abc123",
          200,
          "public, max-age=31536000, immutable",
        ],
        ["/_astro/app.abc123.js", 200, "public, max-age=31536000, immutable"],
        ["/favicon.svg", 200, "public, no-cache, must-revalidate"],
        // A missing file is never stored, whatever rule its path has.
        ["/missing-page", 404, "no-store"],
        ["/_astro/gone.def456.js", 404, "no-store"],
        ["/screenshot-gallery/img/gone.png", 404, "no-store"],
        ["/features", 307, null],
        // A moved document keeps its published URL.
        ["/docs/limits/", 301, null],
        ["/docs/limits", 301, null],
      ] as const) {
        const response = await fetch(new URL(path, base), {
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        const body = await response.text();
        expect(response.status, path).toBe(status);
        // Unknown paths get the site's 404 page; the slashless form of a
        // page redirects to the served form that links and canonicals use.
        if (status === 404)
          expect(body, path).toBe("<html>not found fixture</html>");
        if (status === 307)
          expect(response.headers.get("Location"), path).toBe(`${path}/`);
        if (status === 301)
          expect(response.headers.get("Location"), path).toBe(
            "/docs/limits-hard/",
          );
        if (policy)
          expect(response.headers.get("Cache-Control"), path).toBe(policy);
        expect(response.headers.get("X-Robots-Tag"), path).toBe(
          tier === "staging" ? "noindex, nofollow" : null,
        );
      }
      // Cloudflare answers a page navigation without the Worker's script unless
      // the configuration says otherwise, and answers a browser that kept the
      // 404 with "not modified" under the rule of its path.
      const missing = new URL("/_astro/gone.def456.js", base);
      const first = await fetch(missing, { signal: AbortSignal.timeout(5000) });
      const etag = first.headers.get("ETag");
      if (etag === null) throw new Error("The 404 page has no ETag");
      const requests: Record<string, string>[] = [
        { Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
        { "If-None-Match": etag },
      ];
      for (const headers of requests) {
        const response = await fetch(missing, {
          headers,
          signal: AbortSignal.timeout(5000),
        });
        const asked = JSON.stringify(headers);
        expect(await response.text(), asked).toBe(
          "<html>not found fixture</html>",
        );
        expect(response.status, asked).toBe(404);
        expect(response.headers.get("Cache-Control"), asked).toBe("no-store");
      }
    } finally {
      clearTimeout(timer);
      child.kill("SIGINT");
      await child.exited;
      await stderr;
      await rm(root, { recursive: true, force: true });
    }
  }, 40_000);
}
