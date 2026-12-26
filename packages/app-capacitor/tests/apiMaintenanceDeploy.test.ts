import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  copyRepoFiles,
  createRealTempDir,
  readCallLog,
  removeDir,
  runCapturedProcess,
  writeExecutables,
} from "./support/shellScriptTestKit";

const script = "packages/api/scripts/deployApiMaintenance.sh";

/**
 * Runs deployApiMaintenance.sh with stubbed Git, Wrangler, curl, and sleep.
 * `answers` is the header block each successive curl call prints.
 */
async function runMaintenance(
  tier: string,
  options: {
    readonly authorization?: string;
    readonly answers?: readonly string[];
  } = {},
) {
  const root = await createRealTempDir("tearleads-api-maintenance-");
  const log = resolve(root, "calls.log");
  const record = (line: string) => `printf '%s\\n' "${line}" >> "$T_LOG"`;
  try {
    await copyRepoFiles(root, [script, "terraform/scripts/teardownGuard.sh"]);
    const answers = options.answers ?? [];
    for (const [index, answer] of answers.entries()) {
      await Bun.write(resolve(root, `answer-${index}`), answer);
    }
    await writeExecutables(root, {
      "terraform/scripts/common.sh": [
        `load_secrets_env() { ${record("secrets|$1")}; TF_VAR_domain=example.test; }`,
        'validate_domain_env() { [ -n "$TF_VAR_domain" ]; }',
        `export_wrangler_env() { ${record("wrangler-env")}; }`,
        'tier_api_hostname() { case "$1" in prod) echo "api.$TF_VAR_domain" ;; *) echo "api-$1.$TF_VAR_domain" ;; esac; }',
      ],
      "bin/git": '#!/bin/sh\nprintf "%s\\n" "$T_ROOT"',
      "bin/bunx": `#!/bin/sh\n${record('bunx|$(basename "$PWD")|$*')}`,
      "bin/sleep": `#!/bin/sh\n${record("sleep|$*")}`,
      "bin/curl": [
        "#!/bin/sh",
        'n=$(cat "$T_ROOT/curl-count" 2>/dev/null || echo 0)',
        'echo $((n + 1)) > "$T_ROOT/curl-count"',
        `${record("curl|$*")}`,
        '[ -f "$T_ROOT/answer-$n" ] || exit 7',
        'cat "$T_ROOT/answer-$n"',
      ],
    });
    const { exitCode, stdout, stderr } = await runCapturedProcess(
      ["bash", resolve(root, script), tier],
      {
        cwd: root,
        env: {
          PATH: `${root}/bin:/usr/bin:/bin`,
          T_ROOT: root,
          T_LOG: log,
          ...(options.authorization
            ? { TEARLEADS_TEARDOWN_TIER: options.authorization }
            : {}),
        },
      },
    );
    const calls = await readCallLog(log);
    return { exitCode, stdout, stderr, calls };
  } finally {
    await removeDir(root);
  }
}

const maintenanceAnswer =
  "HTTP/2 503\r\nretry-after: 120\r\nX-Tearleads-Maintenance: reset\r\n\r\n";
const apiAnswer = "HTTP/2 200\r\ncontent-type: application/json\r\n\r\n";

for (const authorization of ["", "staging"]) {
  test(`refuses production ${authorization ? "authorized for staging" : "without authorization"}`, async () => {
    const result = await runMaintenance("prod", {
      authorization,
      answers: [maintenanceAnswer],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "Production is destroyed only through scripts/deploy/destroyProduction.sh",
    );
    expect(result.calls).toEqual([]);
  });
}

const probe =
  "curl|-sS --max-time 10 -o /dev/null -D - https://api.example.test/";
// Covers global edge propagation, 30 s waitUntil work, and ordinary requests;
// data phases fence longer HTTP or Cron invocations.
const drain = "sleep|60";

test("publishes the maintenance Worker, waits for it, then drains old invocations", async () => {
  const result = await runMaintenance("prod", {
    authorization: "prod",
    answers: [apiAnswer, apiAnswer, maintenanceAnswer],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls).toEqual([
    "secrets|prod",
    "wrangler-env",
    "bunx|api|--no-install wrangler deploy --config wrangler.maintenance.jsonc --env prod",
    probe,
    "sleep|2",
    probe,
    "sleep|2",
    probe,
    drain,
  ]);
  expect(result.stdout).toContain("API maintenance is live (prod)");
});

test("staging needs no production authorization", async () => {
  const result = await runMaintenance("staging", {
    answers: [maintenanceAnswer],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls).toContain(
    "bunx|api|--no-install wrangler deploy --config wrangler.maintenance.jsonc --env staging",
  );
  expect(result.calls.slice(-2)).toEqual([
    "curl|-sS --max-time 10 -o /dev/null -D - https://api-staging.example.test/",
    drain,
  ]);
});

test("fails when the hostname never serves the maintenance response", async () => {
  const result = await runMaintenance("staging", {
    answers: Array.from({ length: 30 }, () => apiAnswer),
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "did not answer with the maintenance response",
  );
  expect(result.calls.filter((call) => call.startsWith("curl|"))).toHaveLength(
    30,
  );
  expect(result.calls).not.toContain(drain);
  expect(result.stdout).not.toContain("API maintenance is live");
});

// More than a pipe holds, so a reader that stops at its match fails the writer.
const padding = `x-padding: ${"0".repeat(1_000)}\r\n`.repeat(200);

test("sees the maintenance header ahead of a long reply", async () => {
  const result = await runMaintenance("staging", {
    answers: [`HTTP/2 503\r\nx-tearleads-maintenance: reset\r\n${padding}\r\n`],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.at(-1)).toBe(drain);
  expect(result.calls).not.toContain("sleep|2");
});

test("keeps waiting on a long reply without the header and on a failed request", async () => {
  // Only the first request has an answer; curl fails for the rest.
  const result = await runMaintenance("staging", {
    answers: [`HTTP/2 200\r\n${padding}\r\n`],
  });
  expect(result.exitCode).toBe(1);
  expect(result.calls.filter((call) => call.startsWith("curl|"))).toHaveLength(
    30,
  );
  expect(result.calls).not.toContain(drain);
});

test("rejects an unknown tier before loading credentials", async () => {
  const result = await runMaintenance("dev");
  expect(result.exitCode).toBe(1);
  expect(result.calls).toEqual([]);
});
