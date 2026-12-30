import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PRODUCTION_URL_TAGS, STAGING_ROBOTS_META } from "./injectTierMeta";

export async function writeFixtureFile(
  path: string,
  contents: string,
  executable = false,
) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  if (executable) await chmod(path, 0o755);
}

export interface DeployFixtureOptions {
  readonly env?: Record<string, string>;
  readonly failure?: string;
}

const TEST_ML_DSA87_PK_BASE64 = Buffer.alloc(2592, 0x42).toString("base64");
const TEST_ED25519_WITNESS_KEYS = Array.from({ length: 4 }, () =>
  Buffer.from(
    generateKeyPairSync("ed25519")
      .publicKey.export({ type: "spki", format: "der" })
      .subarray(-32),
  ).toString("base64"),
);

export function testTransparencyManifestJson(
  tier: "staging" | "production",
): string {
  const manifestTier = tier === "staging" ? "staging" : "prod";
  const count = manifestTier === "prod" ? 4 : 1;
  const witnesses = TEST_ED25519_WITNESS_KEYS.slice(0, count)
    .map(
      (publicKey, i) =>
        `{"witnessId":"w${i + 1}.tearleads.com/v1","algorithm":"ed25519-cosignature-v1","publicKey":"${publicKey}"}`,
    )
    .join(",");
  return `{"version":1,"tier":"${manifestTier}","globalLog":{"logId":"transparency.tearleads.com/v1/${manifestTier}","logMlDsa87PublicKey":"${TEST_ML_DSA87_PK_BASE64}","c2spEd25519PublicKey":null,"genesisAnchor":{"treeSize":0,"logRoot":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","sourceCheckpoint":null},"witnesses":[${witnesses}],"requiredWitnesses":${manifestTier === "prod" ? 3 : 1},"maxColludingFaults":${manifestTier === "prod" ? 1 : 0}},"orgShards":{}}`;
}

export async function deployFixture(
  tier: "staging" | "production",
  options: string | DeployFixtureOptions = {},
) {
  const normalized =
    typeof options === "string" ? { failure: options } : options;
  const failure = normalized.failure ?? "";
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
  await writeFixtureFile(
    join(root, "package.json"),
    '{"workspaces":["packages/app-web"]}',
  );
  await writeFixtureFile(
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
  const manifestForTier =
    failure === "bad-manifest"
      ? testTransparencyManifestJson(
          tier === "staging" ? "production" : "staging",
        )
      : testTransparencyManifestJson(tier);
  const sourceRoot = join(import.meta.dir, "../../..");
  await Promise.all([
    symlink(join(sourceRoot, "packages/core"), join(root, "packages/core")),
    symlink(join(sourceRoot, "node_modules"), join(root, "node_modules")),
  ]);
  await writeFixtureFile(
    join(root, "terraform/scripts/common.sh"),
    `load_secrets_env() {
  TF_VAR_domain=example.test
  SENTRY_STAGING_DSN=https://${"a".repeat(32)}@o1.ingest.us.sentry.io/11
  SENTRY_PRODUCTION_DSN=https://${"b".repeat(32)}@o1.ingest.us.sentry.io/22
  SENTRY_STAGING_PROJECT=web-staging
  SENTRY_PRODUCTION_PROJECT=web-production
  SENTRY_ORG=fixture
  export SENTRY_AUTH_TOKEN=private-upload-token
  export BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON='${manifestForTier}'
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
  await writeFixtureFile(
    join(root, "bin/bun"),
    `#!/bin/bash
set -eu
case "$1 $2" in
  '--no-env-file --config=/dev/null') exec "$WEB_DEPLOY_BUN" "$@" ;;
  'run build')
    printf 'build|%s|%s\\n' "$BUN_PUBLIC_APP_VARIANT" "$APP_WEB_TIER" >> "$WEB_DEPLOY_LOG"
    printf 'warning|%s|%s|%s\\n' "$BUN_PUBLIC_APP_VARIANT" "$APP_WEB_TIER" "\${BUN_PUBLIC_SHOW_TEST_SYSTEM_WARNING:-unset}" >> "$WEB_DEPLOY_LOG"
    printf 'manifest|%s|%s|%s\\n' "$BUN_PUBLIC_APP_VARIANT" "$APP_WEB_TIER" "\${BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON:-unset}" >> "$WEB_DEPLOY_LOG"
    sh "$WEB_DEPLOY_ROOT/scripts/lib/withBuildInfoEnv.sh" sh -c 'test "$BUN_PUBLIC_GIT_SHA" = "$WEB_DEPLOY_EXPECTED_SHA"'
    test -z "\${SENTRY_AUTH_TOKEN:-}"
    test "$BUN_PUBLIC_API_BASE_URL" = "https://$WEB_DEPLOY_API_HOSTNAME"
    umask 077
    rm -rf dist
    mkdir -p dist/pdfjs/current/cmaps dist/engine/new1
    {
      printf '<!doctype html><head>'
      # Mirrors scripts/injectTierMeta.ts, or breaks it for a failure case.
      case "$APP_WEB_TIER:$WEB_DEPLOY_FAILURE" in
        staging:missing-noindex | prod:missing-canonical) ;;
        staging:staging-canonical | prod:production-noindex)
          printf '%s' '${PRODUCTION_URL_TAGS}${STAGING_ROBOTS_META}' ;;
        staging:*) printf '%s' '${STAGING_ROBOTS_META}' ;;
        prod:*) printf '%s' '${PRODUCTION_URL_TAGS}' ;;
      esac
      printf '<link rel="stylesheet" href="/chunk-%s.css" />' "$BUN_PUBLIC_APP_VARIANT"
      printf '<script defer src="/boot-recovery.js"></script></head>'
      printf '<body><div id="root">%s</div>' "$BUN_PUBLIC_APP_VARIANT"
      printf '<script type="module" src="/chunk-%s.js"></script></body>' "$BUN_PUBLIC_APP_VARIANT"
    } > dist/index.html
    printf 'app code' > "dist/chunk-$BUN_PUBLIC_APP_VARIANT.js"
    printf 'body{}' > "dist/chunk-$BUN_PUBLIC_APP_VARIANT.css"
    printf 'boot recovery' > dist/boot-recovery.js
    printf '[]' > dist/bundled-icons-new1.json
    printf '\\0asm new core' > dist/tearleads-core-new1.wasm
    if [[ "$WEB_DEPLOY_FAILURE" == missing-script ]]; then
      rm "dist/chunk-$BUN_PUBLIC_APP_VARIANT.js"
    elif [[ "$WEB_DEPLOY_FAILURE" == multiple-scripts ]]; then
      printf 'unexpected entry' > dist/chunk-other.js
    fi
    if [[ "$WEB_DEPLOY_FAILURE" != missing-map ]]; then
      printf '{}' > "dist/chunk-$BUN_PUBLIC_APP_VARIANT.js.map"
    fi
    printf 'new engine' > dist/engine/new1/engine-worker.js
    printf '\\0asm new sqlite' > dist/engine/new1/sqlite3.wasm
    printf '\\0asm new wasm' > dist/engine/new1/tearleads_engine_wasm.wasm
    printf 'const PRECACHE_URLS = ["/","/boot-recovery.js","/bundled-icons-new1.json","/chunk-%s.css","/chunk-%s.js","/engine/new1/engine-worker.js","/engine/new1/sqlite3.wasm","/engine/new1/tearleads_engine_wasm.wasm","/pdfjs/current/pdf.worker.js","/tearleads-core-new1.wasm"];' "$BUN_PUBLIC_APP_VARIANT" "$BUN_PUBLIC_APP_VARIANT" > dist/sw.js
    printf 'vendor' > dist/pdfjs/current/pdf.worker.js
    printf 'Apache-2.0' > dist/pdfjs/current/cmaps/LICENSE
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
    printf 'publish|%s|%s\\n' "$variant" "$4" >> "$WEB_DEPLOY_LOG"
    mkdir -p "$WEB_DEPLOY_ROOT/publish-snapshots"
    count_file="$WEB_DEPLOY_ROOT/publish-snapshots/.count"
    count=0
    if [[ -f "$count_file" ]]; then count="$(<"$count_file")"; fi
    count=$((count + 1))
    printf '%s' "$count" > "$count_file"
    # Wrangler publishes whatever the staged directory holds at that moment.
    cp -R "dist-$variant" "$WEB_DEPLOY_ROOT/publish-snapshots/$count-$variant"
    rm -rf "$WEB_DEPLOY_ROOT/published-$variant"
    cp -R "dist-$variant" "$WEB_DEPLOY_ROOT/published-$variant"
    if [[ "\${WEB_DEPLOY_SYNC_LIVE:-1}" == 1 ]]; then
      host="$variant\${WEB_DEPLOY_HOST_SUFFIX}"
      mkdir -p "$WEB_DEPLOY_ROOT/live"
      rm -rf "$WEB_DEPLOY_ROOT/live/$host"
      cp -R "dist-$variant" "$WEB_DEPLOY_ROOT/live/$host"
    fi
    ;;
  *) exit 1 ;;
esac
`,
    true,
  );
  // The live site, from the files under live/<host>. None exist by default, as
  // on the first deploy of a tier. Supports both asset fetches (-o <path>) and
  // propagation status polls (-w '%{http_code}').
  await writeFixtureFile(
    join(root, "bin/curl"),
    `#!/bin/bash
set -eu
out=/dev/stdout
write_code=0
while [[ $# -gt 1 ]]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -w) write_code=1; shift ;;
    --max-time) shift ;;
  esac
  shift
done
rel="\${1#https://}"
if [[ "$rel" == */ ]]; then
  rel="\${rel}index.html"
fi
file="$WEB_DEPLOY_ROOT/live/$rel"
if [[ "$write_code" -eq 1 ]]; then
  poll_file="$WEB_DEPLOY_ROOT/.poll-count"
  polls=0
  if [[ -f "$poll_file" ]]; then polls="$(<"$poll_file")"; fi
  polls=$((polls + 1))
  printf '%s' "$polls" > "$poll_file"
  code=404
  if [[ "\${WEB_DEPLOY_POLL_ALWAYS_404:-0}" != 1 ]]; then
    delay="\${WEB_DEPLOY_POLL_DELAY_COUNT:-0}"
    if (( polls > delay )) && [[ -f "$file" ]]; then
      code=200
    fi
  fi
  printf 'poll|%s|%s\\n' "$rel" "$code" >> "$WEB_DEPLOY_LOG"
  printf '%s' "$code"
  exit 0
fi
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
    run: (extraEnv: Record<string, string> = {}) =>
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
          WEB_DEPLOY_HOST_SUFFIX:
            tier === "staging" ? "-staging.example.test" : ".example.test",
          APP_WEB_PROPAGATION_POLL_SECONDS: "0",
          APP_WEB_SETTLE_SECONDS: "0",
          ...normalized.env,
          ...extraEnv,
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    cleanup: () => rm(matrix, { recursive: true, force: true }),
  };
}
