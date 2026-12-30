import { expect, test } from "bun:test";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  deployFixture,
  testTransparencyManifestJson,
  writeFixtureFile,
} from "./deployAppWeb.testUtils";
import { PRODUCTION_URL_TAGS, STAGING_ROBOTS_META } from "./injectTierMeta";

test.each(["staging", "production"] as const)(
  "%s uploads only the app map pair and publishes each variant from its own staged assets",
  async (tier) => {
    const fixture = await deployFixture(tier);
    const wranglerTier = tier === "staging" ? "staging" : "prod";
    try {
      const result = fixture.run();
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(
        (await readFile(fixture.uploads, "utf8")).trim().split("\n").sort(),
      ).toEqual(["dist/chunk-app.js", "dist/chunk-app.js.map"]);
      for (const variant of ["app", "demo"] as const) {
        const published = join(fixture.root, `published-${variant}`);
        const html = await readFile(join(published, "index.html"), "utf8");
        expect(html).toContain(`<div id="root">${variant}</div>`);
        expect(html).toContain(
          tier === "staging" ? STAGING_ROBOTS_META : PRODUCTION_URL_TAGS,
        );
        expect(
          await readFile(join(published, `chunk-${variant}.js`), "utf8"),
        ).toBe("app code");
        expect(await readFile(join(published, ".assetsignore"), "utf8")).toBe(
          "*.map\n",
        );
        const headers = await readFile(join(published, "_headers"), "utf8");
        for (const expectedHeader of [
          "Content-Security-Policy:",
          "script-src 'self' 'wasm-unsafe-eval' https://js.stripe.com https://*.js.stripe.com",
          "frame-src 'self' blob: https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://checkout.stripe.com",
          "media-src 'self' blob:",
          "frame-ancestors 'none'",
          "X-Frame-Options: DENY",
          "X-Content-Type-Options: nosniff",
          "Referrer-Policy: strict-origin-when-cross-origin",
          "/index.html\n  Cache-Control: no-cache",
          "/boot-recovery.js\n  Cache-Control: no-cache",
          "/manifest.webmanifest\n  Content-Type: application/manifest+json\n  Cache-Control: no-cache",
          "/sw.js\n  Cache-Control: no-cache",
        ]) {
          expect(headers).toContain(expectedHeader);
        }
        for (const hashed of [
          "/chunk-*",
          "/bundled-icons-*.json",
          "/engine/*",
          "/tearleads-core-*.wasm",
        ]) {
          expect(headers).toContain(
            `${hashed}\n  Cache-Control: public, max-age=31536000, immutable`,
          );
        }
        if (tier === "staging") {
          expect(headers).toEndWith("/*\n  X-Robots-Tag: noindex, nofollow\n");
        } else {
          expect(headers).not.toContain("X-Robots-Tag");
        }
        // Only the app host names the iOS app for its saved passwords.
        const association = Bun.file(
          join(published, ".well-known/apple-app-site-association"),
        );
        const associationType =
          "/.well-known/apple-app-site-association\n  Content-Type: application/json\n";
        if (variant === "app") {
          expect(JSON.parse(await association.text())).toEqual({
            webcredentials: {
              apps: [
                tier === "staging"
                  ? "ABCDE12345.com.tearleads.staging.app"
                  : "ABCDE12345.com.tearleads.app",
              ],
            },
          });
          expect(headers).toContain(associationType);
        } else {
          expect(await association.exists()).toBe(false);
          expect(headers).not.toContain("apple-app-site-association");
        }
        await expect(
          stat(
            join(published, `chunk-${variant === "app" ? "demo" : "app"}.js`),
          ),
        ).rejects.toThrow();
      }
      const calls = await readFile(fixture.log, "utf8");
      const expectedManifest = testTransparencyManifestJson(tier);
      expect(calls).toContain(
        `manifest|app|${wranglerTier}|${expectedManifest}`,
      );
      expect(calls).toContain(
        `manifest|demo|${wranglerTier}|${expectedManifest}`,
      );
      const callLines = calls.trim().split("\n");
      expect(callLines).toContain(
        `warning|app|${wranglerTier}|${tier === "staging" ? "true" : "false"}`,
      );
      expect(callLines).toContain(`warning|demo|${wranglerTier}|true`);
      expect(calls).toContain(`build|app|${wranglerTier}`);
      expect(calls).toContain(`build|demo|${wranglerTier}`);
      expect(calls).toContain(`--project web-${tier}`);
      expect(calls).toContain(`--release tearleads-web@${fixture.commit}`);
      expect(calls).toContain(`--dist ${tier}-app`);
      expect(calls).toContain(`publish|app|${wranglerTier}`);
      expect(calls).toContain(`publish|demo|${wranglerTier}`);
      expect(calls.indexOf("upload|")).toBeLessThan(calls.indexOf("publish|"));
      expect(calls.indexOf("build|demo")).toBeLessThan(
        calls.indexOf("publish|"),
      );
      expect(calls.trim().split("\n").at(-1)).toBe(
        `purge|example.test ${
          tier === "staging"
            ? "app-staging.example.test demo-staging.example.test"
            : "app.example.test demo.example.test"
        }`,
      );
    } finally {
      await fixture.cleanup();
    }
  },
);

test("a deploy retains every versioned asset that the live service worker names", async () => {
  const fixture = await deployFixture("production");
  const live = (path: string) => join(fixture.root, "live", path);
  const core = "\0asm live core";
  const published = (variant: string, name: string) =>
    Bun.file(join(fixture.root, `published-${variant}`, name));
  try {
    await writeFixtureFile(
      live("app.example.test/sw.js"),
      'const PRECACHE_URLS = ["/","/bundled-icons-live1.json","/chunk-live.css","/chunk-live.js","/engine-worker.js","/engine/live1/engine-worker.js","/engine/live1/sqlite3.wasm","/engine/live1/tearleads_engine_wasm.wasm","/pdfjs/1.0.0/pdf.worker.js","/tearleads-core-live1.wasm"];',
    );
    await writeFixtureFile(
      live("app.example.test/tearleads-core-live1.wasm"),
      core,
    );
    await writeFixtureFile(live("app.example.test/chunk-live.js"), "live page");
    await writeFixtureFile(
      live("app.example.test/chunk-live.css"),
      "body{color:black}",
    );
    await writeFixtureFile(
      live("app.example.test/bundled-icons-live1.json"),
      '[["a","b","c","d"]]',
    );
    await writeFixtureFile(
      live("app.example.test/engine-worker.js"),
      "unhashed engine",
    );
    await writeFixtureFile(
      live("app.example.test/pdfjs/1.0.0/pdf.worker.js"),
      "old pdf worker",
    );
    const engine = {
      "engine/live1/engine-worker.js": "live engine",
      "engine/live1/sqlite3.wasm": "\0asm live sqlite",
      "engine/live1/tearleads_engine_wasm.wasm": "\0asm live engine",
    };
    for (const [path, text] of Object.entries(engine)) {
      await writeFixtureFile(live(`app.example.test/${path}`), text);
    }
    // The demo site names a WASM file but answers with HTML instead.
    await writeFixtureFile(
      live("demo.example.test/sw.js"),
      'const PRECACHE_URLS = ["/tearleads-core-live2.wasm"];',
    );
    await writeFixtureFile(
      live("demo.example.test/tearleads-core-live2.wasm"),
      "<html>",
    );

    const result = fixture.run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(await published("app", "tearleads-core-live1.wasm").text()).toBe(
      core,
    );
    expect(await published("app", "tearleads-core-new1.wasm").text()).toBe(
      "\0asm new core",
    );
    for (const [path, text] of Object.entries(engine)) {
      expect(await published("app", path).text()).toBe(text);
    }
    expect(await published("app", "engine-worker.js").text()).toBe(
      "unhashed engine",
    );
    expect(await published("app", "engine/new1/engine-worker.js").text()).toBe(
      "new engine",
    );
    expect(await published("app", "chunk-live.js").text()).toBe("live page");
    expect(await published("app", "chunk-live.css").text()).toBe(
      "body{color:black}",
    );
    expect(await published("app", "bundled-icons-live1.json").text()).toBe(
      '[["a","b","c","d"]]',
    );
    expect(await published("app", "pdfjs/1.0.0/pdf.worker.js").text()).toBe(
      "old pdf worker",
    );
    expect(await published("demo", "tearleads-core-live2.wasm").exists()).toBe(
      false,
    );
    expect(result.stderr.toString()).toContain(
      "Could not download /tearleads-core-live2.wasm from demo.example.test",
    );
  } finally {
    await fixture.cleanup();
  }
});

test.each([
  ["staging", "missing-map"],
  ["staging", "missing-script"],
  ["staging", "multiple-scripts"],
  ["staging", "upload"],
  ["staging", "missing-noindex"],
  ["staging", "staging-canonical"],
  ["production", "production-noindex"],
  ["production", "missing-canonical"],
] as const)(
  "%s %s failure stops publication before anything is published",
  async (tier, failure) => {
    const fixture = await deployFixture(tier, failure);
    try {
      const result = fixture.run();
      expect(result.exitCode).not.toBe(0);
      const calls = await readFile(fixture.log, "utf8");
      expect(calls).not.toContain("publish|");
      expect(calls).not.toContain("build|demo");
    } finally {
      await fixture.cleanup();
    }
  },
);

test.each([
  [
    "staging",
    "missing-team-id",
    "TEAM_ID must be the 10-character Apple team ID that signs com.tearleads.staging.app",
  ],
  [
    "production",
    "lowercase-team-id",
    "TEAM_ID must be the 10-character Apple team ID that signs com.tearleads.app",
  ],
  [
    "production",
    "short-team-id",
    "TEAM_ID must be the 10-character Apple team ID that signs com.tearleads.app",
  ],
  [
    "production",
    "bad-manifest",
    'Invalid BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON: transparency trust manifest tier must be "prod"',
  ],
] as const)(
  "%s %s stops the deploy before anything is built",
  async (tier, failure, expectedError) => {
    const fixture = await deployFixture(tier, failure);
    try {
      const result = fixture.run();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(expectedError);
      expect(await Bun.file(fixture.log).exists()).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  },
);

test("an exported app cannot publish with its parent's Sentry release", async () => {
  const fixture = await deployFixture("production");
  try {
    await rm(join(fixture.root, ".git"), { recursive: true });
    const result = fixture.run();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(
      "Sentry release requires a Git checkout with a commit",
    );
    expect(await Bun.file(fixture.log).exists()).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});

test("src/index.html contains no inline scripts blocked by the strict CSP", async () => {
  const html = await readFile(
    join(import.meta.dir, "../src/index.html"),
    "utf8",
  );
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  expect(scripts.length).toBeGreaterThan(0);
  for (const [, attrs, body] of scripts) {
    expect(attrs).toMatch(/\bsrc=/i);
    expect(body?.trim()).toBe("");
  }
});

test("src/index.tsx gates showTestSystemWarning behind explicit BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING", async () => {
  const entry = await readFile(
    join(import.meta.dir, "../src/index.tsx"),
    "utf8",
  );
  expect(entry).toContain(
    'process.env.BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING === "true"',
  );
  expect(entry).toMatch(/\bshowTestSystemWarning\b/);
});
