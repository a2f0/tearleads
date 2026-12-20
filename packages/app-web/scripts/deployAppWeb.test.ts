import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PRODUCTION_URL_TAGS, STAGING_ROBOTS_META } from "./injectTierMeta";

async function write(path: string, contents: string, executable = false) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  if (executable) await chmod(path, 0o755);
}

async function deployFixture(tier: "staging" | "production", failure = "") {
  const { PATH } = process.env;
  const matrix = await mkdtemp(join(tmpdir(), "tearleads web "));
  const root = join(matrix, "checkouts/tearleads");
  const scripts = join(root, "packages/app-web/scripts");
  const log = join(root, "commands.log");
  const uploads = join(root, "uploads.log");
  const suffix = tier === "staging" ? "Staging" : "Production";
  await mkdir(scripts, { recursive: true });
  await mkdir(join(root, "scripts/lib"), { recursive: true });
  for (const name of ["withBuildInfoEnv.sh", "packageVersions.ts"])
    await copyFile(
      join(import.meta.dir, "../../../scripts/lib", name),
      join(root, "scripts/lib", name),
    );
  await write(
    join(root, "package.json"),
    '{"workspaces":["packages/app-web"]}',
  );
  await write(
    join(root, "packages/app-web/package.json"),
    '{"name":"app-web","version":"1.0.0"}',
  );
  for (const name of [
    "deployAppWeb.sh",
    "sentryEnv.sh",
    `deploy${suffix}AppWeb.sh`,
  ]) {
    await copyFile(join(import.meta.dir, name), join(scripts, name));
    await chmod(join(scripts, name), 0o755);
  }
  await write(
    join(root, "terraform/scripts/common.sh"),
    `load_secrets_env() {
  TF_VAR_domain=example.test
  SENTRY_STAGING_DSN=https://${"a".repeat(32)}@o1.ingest.us.sentry.io/11
  SENTRY_PRODUCTION_DSN=https://${"b".repeat(32)}@o1.ingest.us.sentry.io/22
  SENTRY_STAGING_PROJECT=web-staging
  SENTRY_PRODUCTION_PROJECT=web-production
  SENTRY_ORG=fixture
  export SENTRY_AUTH_TOKEN=private-upload-token
  case "$WEB_DEPLOY_FAILURE" in
    missing-team-id) ;;
    lowercase-team-id) TEAM_ID=abcde12345 ;;
    short-team-id) TEAM_ID=ABCDE1234 ;;
    *) TEAM_ID=ABCDE12345 ;;
  esac
}
validate_domain_env() { :; }
validate_stripe_env() { :; }
export_wrangler_env() { export CLOUDFLARE_API_TOKEN=fixture-token; }
tier_api_hostname() { case "$1" in staging) echo api-staging.example.test ;; prod) echo api.example.test ;; esac; }
tier_app_hostname() { case "$1" in staging) echo app-staging.example.test ;; prod) echo app.example.test ;; esac; }
tier_demo_hostname() { case "$1" in staging) echo demo-staging.example.test ;; prod) echo demo.example.test ;; esac; }
purge_cloudflare_cache_for_hosts() { printf 'purge|%s\\n' "$*" >> "$WEB_DEPLOY_LOG"; }
`,
  );
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();
  git(matrix, "init", "--quiet");
  git(root, "init", "--quiet");
  const commitFixture = (cwd: string, message: string) =>
    git(
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-qm",
      message,
    );
  commitFixture(root, "checkout");
  commitFixture(matrix, "matrix");
  const commit = git(root, "rev-parse", "HEAD");
  const shortCommit = git(root, "rev-parse", "--short", "HEAD");
  // The release identifies the whole checkout, even with a nested Git directory.
  git(join(root, "packages/app-web"), "init", "--quiet");
  await write(
    join(root, "bin/bun"),
    `#!/bin/bash
set -eu
case "$1 $2" in
  '--no-env-file --config=/dev/null') exec "$WEB_DEPLOY_BUN" "$@" ;;
  'run build')
    printf 'build|%s|%s\\n' "$BUN_PUBLIC_APP_VARIANT" "$APP_WEB_TIER" >> "$WEB_DEPLOY_LOG"
    sh "$WEB_DEPLOY_ROOT/scripts/lib/withBuildInfoEnv.sh" sh -c 'test "$BUN_PUBLIC_GIT_SHA" = "$WEB_DEPLOY_EXPECTED_SHA"'
    test -z "\${SENTRY_AUTH_TOKEN:-}"
    test "$BUN_PUBLIC_API_BASE_URL" = "https://$WEB_DEPLOY_API_HOSTNAME"
    umask 077
    rm -rf dist
    mkdir -p dist/pdfjs/current
    printf '%s' "$BUN_PUBLIC_APP_VARIANT" > dist/index.html
    # Mirrors scripts/injectTierMeta.ts, or breaks it for a failure case.
    case "$APP_WEB_TIER:$WEB_DEPLOY_FAILURE" in
      staging:missing-noindex | prod:missing-canonical) ;;
      staging:staging-canonical | prod:production-noindex)
        printf '%s' '${PRODUCTION_URL_TAGS}${STAGING_ROBOTS_META}' >> dist/index.html ;;
      staging:*) printf '%s' '${STAGING_ROBOTS_META}' >> dist/index.html ;;
      prod:*) printf '%s' '${PRODUCTION_URL_TAGS}' >> dist/index.html ;;
    esac
    printf 'app code' > "dist/chunk-$BUN_PUBLIC_APP_VARIANT.js"
    printf 'new core' > dist/tearleads-core-new1.wasm
    if [[ "$WEB_DEPLOY_FAILURE" == missing-script ]]; then
      rm "dist/chunk-$BUN_PUBLIC_APP_VARIANT.js"
    elif [[ "$WEB_DEPLOY_FAILURE" == multiple-scripts ]]; then
      printf 'unexpected entry' > dist/chunk-other.js
    fi
    if [[ "$WEB_DEPLOY_FAILURE" != missing-map ]]; then
      printf '{}' > "dist/chunk-$BUN_PUBLIC_APP_VARIANT.js.map"
    fi
    mkdir -p dist/engine/new1
    printf 'new engine' > dist/engine/new1/engine-worker.js
    printf 'new wasm' > dist/engine/new1/tearleads_engine_wasm.wasm
    printf 'cache' > dist/sw.js
    printf 'vendor' > dist/pdfjs/current/pdf.worker.js
    ;;
  'run sentry:cli')
    test "$SENTRY_AUTH_TOKEN" = private-upload-token
    printf 'upload|%s\\n' "$*" >> "$WEB_DEPLOY_LOG"
    for path in "$@"; do
      if [[ -f "$path" ]]; then
        printf '%s\\n' "$path" >> "$WEB_DEPLOY_UPLOADS"
      fi
    done
    if [[ "$WEB_DEPLOY_FAILURE" == upload ]]; then exit 7; fi
    ;;
  'run deploy:app' | 'run deploy:demo')
    test "$CLOUDFLARE_API_TOKEN" = fixture-token
    variant="\${2#deploy:}"
    printf 'publish|%s|%s\n' "$variant" "$4" >> "$WEB_DEPLOY_LOG"
    # Wrangler publishes whatever the staged directory holds at that moment.
    cp -R "dist-$variant" "$WEB_DEPLOY_ROOT/published-$variant"
    ;;
  *) exit 1 ;;
esac
`,
    true,
  );
  // The live site, from the files under live/<host>. None exist by default, as
  // on the first deploy of a tier.
  await write(
    join(root, "bin/curl"),
    `#!/bin/bash
set -eu
out=/dev/stdout
while [[ $# -gt 1 ]]; do
  if [[ "$1" == -o ]]; then out="$2"; shift; fi
  shift
done
file="$WEB_DEPLOY_ROOT/live/\${1#https://}"
[[ -f "$file" ]] || exit 22
cat "$file" > "$out"
`,
    true,
  );
  return {
    root,
    commit,
    log,
    uploads,
    run: () =>
      Bun.spawnSync([join(scripts, `deploy${suffix}AppWeb.sh`)], {
        cwd: matrix,
        env: {
          GIT_DIR: join(matrix, ".git"),
          GIT_WORK_TREE: matrix,
          PATH: `${join(root, "bin")}:${PATH ?? ""}`,
          WEB_DEPLOY_ROOT: root,
          WEB_DEPLOY_BUN: process.execPath,
          WEB_DEPLOY_EXPECTED_SHA: shortCommit,
          WEB_DEPLOY_LOG: log,
          WEB_DEPLOY_UPLOADS: uploads,
          WEB_DEPLOY_FAILURE: failure,
          WEB_DEPLOY_API_HOSTNAME:
            tier === "staging"
              ? "api-staging.example.test"
              : "api.example.test",
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    cleanup: () => rm(matrix, { recursive: true, force: true }),
  };
}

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
        expect(await readFile(join(published, "index.html"), "utf8")).toBe(
          `${variant}${tier === "staging" ? STAGING_ROBOTS_META : PRODUCTION_URL_TAGS}`,
        );
        expect(
          await readFile(join(published, `chunk-${variant}.js`), "utf8"),
        ).toBe("app code");
        expect(await readFile(join(published, ".assetsignore"), "utf8")).toBe(
          "*.map\n",
        );
        const headers = await readFile(join(published, "_headers"), "utf8");
        expect(headers).toContain("Content-Security-Policy:");
        expect(headers).toContain(
          "script-src 'self' 'wasm-unsafe-eval' https://js.stripe.com https://*.js.stripe.com",
        );
        expect(headers).toContain(
          "frame-src 'self' blob: https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://checkout.stripe.com",
        );
        expect(headers).toContain("media-src 'self' blob:");
        expect(headers).toContain("frame-ancestors 'none'");
        expect(headers).toContain("X-Frame-Options: DENY");
        expect(headers).toContain("X-Content-Type-Options: nosniff");
        expect(headers).toContain(
          "Referrer-Policy: strict-origin-when-cross-origin",
        );
        expect(headers).toContain("/index.html\n  Cache-Control: no-cache");
        expect(headers).toContain("/sw.js\n  Cache-Control: no-cache");
        for (const hashed of [
          "/chunk-*",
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

test("a deploy keeps the page core and the engine that the live release names", async () => {
  const fixture = await deployFixture("production");
  const live = (path: string) => join(fixture.root, "live", path);
  const core = "\0asm live core";
  const published = (variant: string, name: string) =>
    Bun.file(join(fixture.root, `published-${variant}`, name));
  try {
    await write(
      live("app.example.test/sw.js"),
      'const PRECACHE_URLS = ["/","/chunk-live.js","/engine-worker.js","/engine/live1/engine-worker.js","/engine/live1/tearleads_engine_wasm.wasm","/tearleads-core-live1.wasm"];',
    );
    await write(live("app.example.test/tearleads-core-live1.wasm"), core);
    await write(live("app.example.test/chunk-live.js"), "live page");
    await write(live("app.example.test/engine-worker.js"), "unhashed engine");
    const engine = {
      "engine/live1/engine-worker.js": "live engine",
      "engine/live1/tearleads_engine_wasm.wasm": "\0asm live engine",
    };
    for (const [path, text] of Object.entries(engine)) {
      await write(live(`app.example.test/${path}`), text);
    }
    // The demo site names a file but answers with something else.
    await write(
      live("demo.example.test/sw.js"),
      'const PRECACHE_URLS = ["/tearleads-core-live2.wasm"];',
    );
    await write(live("demo.example.test/tearleads-core-live2.wasm"), "<html>");

    const result = fixture.run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(await published("app", "tearleads-core-live1.wasm").text()).toBe(
      core,
    );
    expect(await published("app", "tearleads-core-new1.wasm").text()).toBe(
      "new core",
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
    expect(await published("app", "chunk-live.js").exists()).toBe(false);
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
  ["staging", "missing-team-id"],
  ["production", "lowercase-team-id"],
  ["production", "short-team-id"],
] as const)(
  "%s %s stops the deploy before anything is built",
  async (tier, failure) => {
    const fixture = await deployFixture(tier, failure);
    try {
      const result = fixture.run();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(
        `TEAM_ID must be the 10-character Apple team ID that signs ${
          tier === "staging" ? "com.tearleads.staging.app" : "com.tearleads.app"
        }`,
      );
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
