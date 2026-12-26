import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { deployFixture, writeFixtureFile } from "./deployAppWeb.testUtils";

interface LiveOverrides {
  readonly coreContents?: string;
  readonly cssContents?: string;
  readonly html?: string;
  readonly iconsContents?: string;
  readonly jsContents?: string;
  readonly sw?: string;
}

async function seedLiveRelease(
  root: string,
  host: string,
  tag: string,
  overrides: LiveOverrides = {},
) {
  const jsPath = `/chunk-${tag}.js`;
  const cssPath = `/chunk-${tag}.css`;
  const iconsPath = `/bundled-icons-${tag}.json`;
  const corePath = `/tearleads-core-${tag}.wasm`;
  const html =
    overrides.html ??
    `<!doctype html><head><link rel="stylesheet" href="${cssPath}" /></head><body><script type="module" src="${jsPath}"></script></body>`;
  const sw =
    overrides.sw ??
    `const PRECACHE_URLS = ["/","${iconsPath}","${cssPath}","${jsPath}","/engine/${tag}/engine-worker.js","/engine/${tag}/sqlite3.wasm","/engine/${tag}/tearleads_engine_wasm.wasm","/pdfjs/${tag}/pdf.worker.js","${corePath}"];`;

  const files: Record<string, string> = {
    "index.html": html,
    "sw.js": sw,
    [jsPath.slice(1)]: overrides.jsContents ?? `live ${tag} js`,
    [cssPath.slice(1)]: overrides.cssContents ?? `/* live ${tag} css */`,
    [iconsPath.slice(1)]: overrides.iconsContents ?? `[["${tag}","a","b","c"]]`,
    [corePath.slice(1)]: overrides.coreContents ?? `\0asm live ${tag} core`,
    [`engine/${tag}/engine-worker.js`]: `live ${tag} engine`,
    [`engine/${tag}/sqlite3.wasm`]: `\0asm live ${tag} sqlite`,
    [`engine/${tag}/tearleads_engine_wasm.wasm`]: `\0asm live ${tag} wasm`,
    [`pdfjs/${tag}/pdf.worker.js`]: `live ${tag} pdf worker`,
  };
  await Promise.all(
    Object.entries(files).map(([rel, contents]) =>
      writeFixtureFile(join(root, "live", host, rel), contents),
    ),
  );
  return { html, sw };
}

async function seedBothHosts(
  root: string,
  appOverrides?: LiveOverrides,
  demoOverrides?: LiveOverrides,
) {
  const [app, demo] = await Promise.all([
    seedLiveRelease(root, "app.example.test", "liveapp1", appOverrides),
    seedLiveRelease(root, "demo.example.test", "livedemo1", demoOverrides),
  ]);
  return { app, demo };
}

async function runSingleStepAndReadStderr(
  fixture: Awaited<ReturnType<typeof deployFixture>>,
  wranglerTier: "prod" | "staging",
): Promise<string> {
  const result = fixture.run();
  const stderr = result.stderr.toString();
  expect(result.exitCode, stderr).toBe(0);
  const lines = (await readFile(fixture.log, "utf8")).trim().split("\n");
  expect(lines.filter((line) => line.startsWith("publish|"))).toEqual([
    `publish|app|${wranglerTier}`,
    `publish|demo|${wranglerTier}`,
  ]);
  expect(lines.some((line) => line.startsWith("poll|"))).toBe(false);
  return stderr;
}

test("two-step publish pre-warms new hashed assets under live shell, polls until 200, then flips", async () => {
  const fixture = await deployFixture("production");
  try {
    const live = await seedBothHosts(fixture.root);

    // First propagation poll returns 404, second returns 200.
    const result = fixture.run({ WEB_DEPLOY_POLL_DELAY_COUNT: "1" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);

    const lines = (await readFile(fixture.log, "utf8")).trim().split("\n");
    expect(lines.filter((line) => line.startsWith("publish|"))).toEqual([
      "publish|app|prod",
      "publish|demo|prod",
      "publish|app|prod",
      "publish|demo|prod",
    ]);
    expect(lines).toContain("poll|app.example.test/chunk-app.js|404");
    expect(lines).toContain("poll|app.example.test/chunk-app.js|200");
    expect(lines).toContain("poll|demo.example.test/chunk-demo.js|200");
    expect(
      lines.indexOf("poll|app.example.test/chunk-app.js|200"),
    ).toBeLessThan(lines.lastIndexOf("publish|app|prod"));
    expect(lines.at(-1)).toBe(
      "purge|example.test app.example.test demo.example.test",
    );

    // Step 1 snapshots serve live index.html and sw.js with both live and new hashed assets.
    const step1App = join(fixture.root, "publish-snapshots/1-app");
    const step1Demo = join(fixture.root, "publish-snapshots/2-demo");
    expect(await readFile(join(step1App, "index.html"), "utf8")).toBe(
      live.app.html,
    );
    expect(await readFile(join(step1App, "sw.js"), "utf8")).toBe(live.app.sw);
    expect(await readFile(join(step1App, "chunk-app.js"), "utf8")).toBe(
      "app code",
    );
    expect(await readFile(join(step1App, "chunk-liveapp1.js"), "utf8")).toBe(
      "live liveapp1 js",
    );
    expect(await readFile(join(step1App, "chunk-liveapp1.css"), "utf8")).toBe(
      "/* live liveapp1 css */",
    );
    expect(
      await readFile(join(step1App, "bundled-icons-liveapp1.json"), "utf8"),
    ).toBe('[["liveapp1","a","b","c"]]');
    expect(await readFile(join(step1Demo, "index.html"), "utf8")).toBe(
      live.demo.html,
    );
    expect(await readFile(join(step1Demo, "chunk-demo.js"), "utf8")).toBe(
      "app code",
    );
    expect(await readFile(join(step1Demo, "chunk-livedemo1.js"), "utf8")).toBe(
      "live livedemo1 js",
    );

    // Step 2 snapshots flip to new index.html and sw.js while retaining live hashed assets.
    const step2App = join(fixture.root, "publish-snapshots/3-app");
    const step2Demo = join(fixture.root, "publish-snapshots/4-demo");
    expect(await readFile(join(step2App, "index.html"), "utf8")).toContain(
      '<script type="module" src="/chunk-app.js"></script>',
    );
    expect(await readFile(join(step2App, "sw.js"), "utf8")).toContain(
      '"/chunk-app.js"',
    );
    expect(await readFile(join(step2App, "chunk-liveapp1.js"), "utf8")).toBe(
      "live liveapp1 js",
    );
    expect(
      await readFile(join(step2App, "pdfjs/liveapp1/pdf.worker.js"), "utf8"),
    ).toBe("live liveapp1 pdf worker");
    expect(await readFile(join(step2Demo, "index.html"), "utf8")).toContain(
      '<script type="module" src="/chunk-demo.js"></script>',
    );
    expect(await readFile(join(step2Demo, "chunk-livedemo1.js"), "utf8")).toBe(
      "live livedemo1 js",
    );
  } finally {
    await fixture.cleanup();
  }
});

test("first deploy on a fresh tier warns and falls back to single-step publish", async () => {
  const fixture = await deployFixture("staging");
  try {
    const stderr = await runSingleStepAndReadStderr(fixture, "staging");
    expect(stderr).toContain(
      "Could not read live sw.js from app-staging.example.test",
    );
  } finally {
    await fixture.cleanup();
  }
});

test("skips Step 1 when the live release already has every new hashed asset", async () => {
  const fixture = await deployFixture("production");
  try {
    for (const [host, variant] of [
      ["app.example.test", "app"],
      ["demo.example.test", "demo"],
    ] as const) {
      await writeFixtureFile(
        join(fixture.root, "live", host, "index.html"),
        `<!doctype html><head><link rel="stylesheet" href="/chunk-${variant}.css" /></head><body><script type="module" src="/chunk-${variant}.js"></script></body>`,
      );
      await writeFixtureFile(
        join(fixture.root, "live", host, "sw.js"),
        `const PRECACHE_URLS = ["/","/boot-recovery.js","/bundled-icons-new1.json","/chunk-${variant}.css","/chunk-${variant}.js","/engine/new1/engine-worker.js","/engine/new1/sqlite3.wasm","/engine/new1/tearleads_engine_wasm.wasm","/pdfjs/current/pdf.worker.js","/tearleads-core-new1.wasm"];`,
      );
    }

    await runSingleStepAndReadStderr(fixture, "prod");
  } finally {
    await fixture.cleanup();
  }
});

test.each([
  {
    name: "skewed live HTML/sw.js snapshots warn and skip Step 1",
    app: {
      // Live HTML names /chunk-skewa.js while live sw.js names /chunk-liveapp1.js.
      html: '<!doctype html><body><script type="module" src="/chunk-skewa.js"></script></body>',
    },
    demo: {
      // Live HTML lacks <!doctype html>.
      html: '<html><body><script type="module" src="/chunk-livedemo1.js"></script></body></html>',
    },
    presentFiles: { "published-app/chunk-liveapp1.js": "live liveapp1 js" },
    absentFiles: [],
    warnings: [
      "Live index HTML (/chunk-skewa.js) and sw.js on app.example.test are inconsistent",
      "Live index HTML from demo.example.test is missing <!doctype html>",
    ],
  },
  {
    name: "HTML-spoofed live JS, CSS, and JSON chunks are rejected and skip Step 1",
    app: {
      jsContents: "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>",
      iconsContents: "  \n<!doctype html><html><body>fallback</body></html>",
    },
    demo: {
      cssContents: "<html><body>Not found</body></html>",
    },
    presentFiles: {},
    absentFiles: [
      "published-app/chunk-liveapp1.js",
      "published-app/bundled-icons-liveapp1.json",
      "published-demo/chunk-livedemo1.css",
    ],
    warnings: [
      "Could not download /chunk-liveapp1.js from app.example.test",
      "Could not download /chunk-livedemo1.css from demo.example.test",
    ],
  },
  {
    name: "failed live page core or missing fixed-name precache asset skips Step 1",
    app: {
      // Live JS and CSS are valid, but the live page core WASM is HTML-spoofed.
      coreContents: "<html><body>502</body></html>",
    },
    demo: {
      // Live sw.js precaches a fixed-name icon removed by the new build.
      sw: 'const PRECACHE_URLS = ["/","/removed-icon.png","/bundled-icons-livedemo1.json","/chunk-livedemo1.css","/chunk-livedemo1.js","/engine/livedemo1/engine-worker.js","/engine/livedemo1/sqlite3.wasm","/engine/livedemo1/tearleads_engine_wasm.wasm","/pdfjs/livedemo1/pdf.worker.js","/tearleads-core-livedemo1.wasm"];',
    },
    presentFiles: {},
    absentFiles: ["published-app/tearleads-core-liveapp1.wasm"],
    warnings: [
      "Could not download /tearleads-core-liveapp1.wasm from app.example.test",
      "Live precache asset /removed-icon.png from demo.example.test is missing from staged assets",
    ],
  },
] as const)(
  "$name",
  async ({ app, demo, presentFiles, absentFiles, warnings }) => {
    const fixture = await deployFixture("production");
    try {
      await seedBothHosts(fixture.root, app, demo);
      const stderr = await runSingleStepAndReadStderr(fixture, "prod");
      for (const warning of warnings) {
        expect(stderr).toContain(warning);
      }
      for (const [rel, expected] of Object.entries(presentFiles)) {
        expect(await readFile(join(fixture.root, rel), "utf8")).toBe(expected);
      }
      for (const rel of absentFiles) {
        expect(await Bun.file(join(fixture.root, rel)).exists()).toBe(false);
      }
    } finally {
      await fixture.cleanup();
    }
  },
);

test("propagation timeout exits non-zero before Step 2 and leaves the live shell unbroken", async () => {
  const fixture = await deployFixture("production");
  try {
    const live = await seedBothHosts(fixture.root);

    const result = fixture.run({
      APP_WEB_PROPAGATION_TIMEOUT_SECONDS: "0",
      WEB_DEPLOY_POLL_ALWAYS_404: "1",
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(
      "Timed out waiting for https://app.example.test/chunk-app.js",
    );

    const lines = (await readFile(fixture.log, "utf8")).trim().split("\n");
    // Only Step 1 ran; Step 2 and Cloudflare cache purge never ran.
    expect(lines.filter((line) => line.startsWith("publish|"))).toEqual([
      "publish|app|prod",
      "publish|demo|prod",
    ]);
    expect(lines.some((line) => line.startsWith("purge|"))).toBe(false);
    // Live shells remain active on both hosts.
    for (const [variant, expected] of [
      ["app", live.app],
      ["demo", live.demo],
    ] as const) {
      expect(
        await readFile(
          join(fixture.root, `published-${variant}/index.html`),
          "utf8",
        ),
      ).toBe(expected.html);
      expect(
        await readFile(
          join(fixture.root, `published-${variant}/sw.js`),
          "utf8",
        ),
      ).toBe(expected.sw);
    }
  } finally {
    await fixture.cleanup();
  }
});
