import { describe, expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { generateCloudflareWitnessEnv } from "../src/envGenerator";

import { readEnv } from "../src/record";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SEED_SENTINEL = Buffer.alloc(32, 0x44).toString("base64");

async function writeExecutable(path: string, source: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, source);
  await chmod(path, 0o755);
}

interface DeployWitnessScenario {
  readonly args?: readonly string[];
  readonly curlFail?: boolean;
  readonly dnsPublished?: boolean;
  readonly existingSecrets?: readonly string[];
  readonly missingWorkerError?: string;
  readonly secretListError?: string;
  readonly tier: "prod" | "staging";
  readonly trace?: boolean;
  readonly workerExists: boolean;
}

async function runDeployWitnessScenario(scenario: DeployWitnessScenario) {
  const root = await mkdtemp(resolve(tmpdir(), "tearleads-deploy-witness-"));
  const logPath = resolve(root, "calls.log");
  const binDir = resolve(root, "bin");
  try {
    let nextByte = 0x42;
    const bundle = generateCloudflareWitnessEnv({
      domain: "fixture.test",
      generateLogSeeds: true,
      randomBytesFn: (len) => {
        const out = new Uint8Array(len).fill(nextByte);
        nextByte += 1;
        return out;
      },
      tier: scenario.tier,
    });

    await mkdir(resolve(root, "packages/witness/scripts"), { recursive: true });
    await mkdir(resolve(root, "scripts/lib"), { recursive: true });
    await mkdir(resolve(root, `.secrets/${scenario.tier}`), {
      recursive: true,
    });
    await cp(
      resolve(REPO_ROOT, "packages/witness/scripts/deployWitness.sh"),
      resolve(root, "packages/witness/scripts/deployWitness.sh"),
    );
    await cp(
      resolve(REPO_ROOT, "scripts/lib/verifyHostname.sh"),
      resolve(root, "scripts/lib/verifyHostname.sh"),
    );
    await chmod(
      resolve(root, "packages/witness/scripts/deployWitness.sh"),
      0o755,
    );
    await Bun.write(
      resolve(root, `.secrets/${scenario.tier}/witness.env`),
      [
        `export WITNESS_SLOTS_JSON='${bundle.witnessSlotsJson}'`,
        `export WITNESS_ALLOWED_LOGS_JSON='${bundle.witnessAllowedLogsJson}'`,
      ].join("\n"),
    );

    const existingListJson = JSON.stringify(
      (
        scenario.existingSecrets ?? [
          "WITNESS_SLOTS_JSON",
          "WITNESS_ALLOWED_LOGS_JSON",
        ]
      ).map((name) => ({ name })),
    );

    await writeExecutable(
      resolve(root, "terraform/scripts/common.sh"),
      [
        `load_secrets_env() { export TF_VAR_domain="fixture.test"; }`,
        `_source_optional_env_file() { [ -f "$1" ] && source "$1" || true; }`,
        `export_wrangler_env() { :; }`,
        `validate_domain_env() { [ -n "\${TF_VAR_domain:-}" ]; }`,
        `validate_tf_state_env() { :; }`,
      ].join("\n"),
    );
    await writeExecutable(
      resolve(root, "terraform/scripts/run-witness-stack.sh"),
      '#!/bin/sh\nprintf "terraform|%s\\n" "$*" >> "$WITNESS_TEST_LOG"\n',
    );
    await writeExecutable(
      resolve(binDir, "bun"),
      '#!/bin/sh\nprintf "bun|%s\\n" "$*" >> "$WITNESS_TEST_LOG"\n',
    );
    await writeExecutable(
      resolve(binDir, "dig"),
      [
        "#!/bin/sh",
        'printf "dig|%s\\n" "$*" >> "$WITNESS_TEST_LOG"',
        'case "$*" in',
        "  '+short NS fixture.test +time=2 +tries=1')",
        "    printf 'ns1.fixture.test.\\n' ;;",
        "  '+short A witness'*)",
        '    if [ "$WITNESS_TEST_DNS_PUBLISHED" = "true" ]; then',
        "      printf '192.0.2.42\\n'",
        "    fi ;;",
        "  *) exit 9 ;;",
        "esac",
      ].join("\n"),
    );
    await writeExecutable(
      resolve(binDir, "curl"),
      [
        "#!/bin/sh",
        'printf "curl|%s\\n" "$*" >> "$WITNESS_TEST_LOG"',
        'if [ "$WITNESS_TEST_CURL_FAIL" = "true" ]; then',
        '  echo "curl: (22) The requested URL returned error: 530" >&2',
        "  exit 22",
        "fi",
      ].join("\n"),
    );
    await writeExecutable(
      resolve(binDir, "sleep"),
      '#!/bin/sh\nprintf "sleep|%s\\n" "$*" >> "$WITNESS_TEST_LOG"\n',
    );
    await writeExecutable(
      resolve(binDir, "bunx"),
      [
        "#!/bin/sh",
        'printf "bunx|%s\\n" "$*" >> "$WITNESS_TEST_LOG"',
        'if [ "$2" = "wrangler" ] && [ "$3" = "secret" ] && [ "$4" = "list" ]; then',
        '  if [ -n "$WITNESS_TEST_SECRET_LIST_ERROR" ]; then',
        '    printf "%s\\n" "$WITNESS_TEST_SECRET_LIST_ERROR" >&2',
        "    exit 1",
        "  fi",
        '  if [ "$WITNESS_TEST_EXISTS" = "false" ] && [ ! -f "$WITNESS_TEST_CREATED" ]; then',
        '    printf "%s\\n" "$WITNESS_TEST_MISSING_ERROR" >&2',
        "    exit 1",
        "  fi",
        `  printf '%s\\n' '${existingListJson}'`,
        "  exit 0",
        "fi",
        'if [ "$2" = "wrangler" ] && [ "$3" = "deploy" ]; then',
        '  case " $* " in *" --dry-run "*) ;; *) touch "$WITNESS_TEST_CREATED" ;; esac',
        "fi",
      ].join("\n"),
    );

    const cmd = [
      "bash",
      ...(scenario.trace ? ["-x"] : []),
      resolve(root, "packages/witness/scripts/deployWitness.sh"),
      scenario.tier,
      ...(scenario.args ?? []),
    ];
    const child = Bun.spawn(cmd, {
      cwd: root,
      env: {
        PATH: `${binDir}:${readEnv(process.env, "PATH") ?? ""}`,
        WITNESS_TEST_CREATED: resolve(root, "worker-created"),
        WITNESS_TEST_CURL_FAIL: String(scenario.curlFail === true),
        WITNESS_TEST_DNS_PUBLISHED: String(scenario.dnsPublished !== false),
        WITNESS_TEST_EXISTS: String(scenario.workerExists),
        WITNESS_TEST_LOG: logPath,
        WITNESS_TEST_MISSING_ERROR:
          scenario.missingWorkerError ??
          `\x1b[31m✘ \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mWorker "tearleads-witness-${scenario.tier}" (env: ${scenario.tier}) not found.\x1b[0m`,
        ...(scenario.secretListError
          ? { WITNESS_TEST_SECRET_LIST_ERROR: scenario.secretListError }
          : {}),
      },
      stderr: "pipe",
      stdout: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const calls = (await readFile(logPath, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean);
    return { calls, exitCode, stderr, stdout };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

function normalizeSecretBulkCall(call: string): string {
  return call.replace(
    /wrangler secret bulk \S+ --env /,
    "wrangler secret bulk <tmp> --env ",
  );
}

describe("deployWitness.sh", () => {
  test("publishes first-time Worker before uploading secrets, then applies Terraform", async () => {
    const result = await runDeployWitnessScenario({
      tier: "staging",
      workerExists: false,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls.map(normalizeSecretBulkCall)).toEqual([
      "bun|scripts/validateWitnessEnv.ts",
      "bunx|--no-install wrangler secret list --env staging --format json",
      "bunx|--no-install wrangler deploy --env staging",
      "bunx|--no-install wrangler secret bulk <tmp> --env staging",
      "bunx|--no-install wrangler secret list --env staging --format json",
      "terraform|staging apply -auto-approve",
      "dig|+short NS fixture.test +time=2 +tries=1",
      "dig|+short A witness-staging.fixture.test @ns1.fixture.test. +time=2 +tries=1",
      "curl|--fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 --max-time 15 --resolve witness-staging.fixture.test:443:192.0.2.42 https://witness-staging.fixture.test/health",
    ]);
  });

  test("publishes first-time Worker on legacy Cloudflare code 10007 as well", async () => {
    const result = await runDeployWitnessScenario({
      missingWorkerError:
        "✘ [ERROR] workers.api.error.script_not_found [code: 10007]",
      tier: "prod",
      workerExists: false,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls[2]).toBe(
      "bunx|--no-install wrangler deploy --env prod",
    );
  });

  test("uploads secrets before deploying existing Worker and deletes stale secrets", async () => {
    const result = await runDeployWitnessScenario({
      existingSecrets: [
        "WITNESS_SLOTS_JSON",
        "WITNESS_ALLOWED_LOGS_JSON",
        "STALE_WITNESS_SECRET",
      ],
      tier: "prod",
      workerExists: true,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls.map(normalizeSecretBulkCall)).toEqual([
      "bun|scripts/validateWitnessEnv.ts",
      "bunx|--no-install wrangler secret list --env prod --format json",
      "bunx|--no-install wrangler secret bulk <tmp> --env prod",
      "bunx|--no-install wrangler deploy --env prod",
      "bunx|--no-install wrangler secret list --env prod --format json",
      "bunx|--no-install wrangler secret delete STALE_WITNESS_SECRET --env prod",
      "terraform|prod apply -auto-approve",
      "dig|+short NS fixture.test +time=2 +tries=1",
      "dig|+short A witness.fixture.test @ns1.fixture.test. +time=2 +tries=1",
      "curl|--fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 --max-time 15 --resolve witness.fixture.test:443:192.0.2.42 https://witness.fixture.test/health",
    ]);
  });

  test("fails when witness hostname never publishes on authoritative nameservers or /health fails", async () => {
    const unpublished = await runDeployWitnessScenario({
      dnsPublished: false,
      tier: "staging",
      workerExists: true,
    });
    expect(unpublished.exitCode).toBe(1);
    expect(unpublished.stderr).toContain(
      "The fixture.test nameservers do not publish witness-staging.fixture.test",
    );
    expect(unpublished.calls.some((call) => call.startsWith("curl|"))).toBe(
      false,
    );

    const unhealthy = await runDeployWitnessScenario({
      curlFail: true,
      tier: "prod",
      workerExists: true,
    });
    expect(unhealthy.exitCode).toBe(22);
    expect(unhealthy.stderr).toContain("returned error: 530");
  });

  test("--dry-run makes no live deploys, secret uploads, or Terraform applies", async () => {
    const result = await runDeployWitnessScenario({
      args: ["--dry-run"],
      tier: "staging",
      workerExists: true,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls).toEqual([
      "bun|scripts/validateWitnessEnv.ts",
      "bunx|--no-install wrangler deploy --env staging --dry-run",
      "terraform|staging plan",
    ]);
  });

  test("aborts without publishing when wrangler secret list fails with a non-404 error", async () => {
    const result = await runDeployWitnessScenario({
      secretListError: "✘ [ERROR] Authentication error [code: 10000]",
      tier: "prod",
      workerExists: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Authentication error [code: 10000]");
    expect(result.stderr).toContain("refusing to guess first-publish ordering");
    expect(result.calls).toEqual([
      "bun|scripts/validateWitnessEnv.ts",
      "bunx|--no-install wrangler secret list --env prod --format json",
    ]);
  });

  test("--skip-terraform skips Terraform while traced runs never leak witness seeds", async () => {
    const result = await runDeployWitnessScenario({
      args: ["--skip-terraform"],
      tier: "prod",
      trace: true,
      workerExists: true,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls.some((call) => call.startsWith("terraform|"))).toBe(
      false,
    );
    expect(result.stderr).toContain("+ ");
    expect(result.stderr).not.toContain(SEED_SENTINEL);
    expect(result.stdout).not.toContain(SEED_SENTINEL);
  });
});
