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

const script = "packages/api/scripts/verifyApi.sh";
const hostname = "api-staging.fixture.test";
const address = "192.0.2.7";

// Runs verifyApi.sh against stub nameservers that publish the API record from
// the given A lookup on (0: never), with curl and sleep recorded, not run.
// The zone's first nsFailures NS lookups fail as an unreachable resolver's
// do: exit 9, with the diagnostic on stdout.
// trailing is how many more addresses follow the first in a published answer.
async function verify(
  publishedFromLookup: number,
  nsFailures = 0,
  trailing = 0,
) {
  const root = await createRealTempDir("tearleads-api-verify-");
  const log = resolve(root, "calls.log");
  try {
    await copyRepoFiles(root, [script, "scripts/lib/verifyHostname.sh"]);
    await writeExecutables(root, {
      "terraform/scripts/common.sh": [
        "load_secrets_env() { export TF_VAR_domain=fixture.test; }",
        "validate_domain_env() { :; }",
        'tier_api_hostname() { echo "api-$1.$TF_VAR_domain"; }',
      ],
      "bin/dig": [
        "#!/bin/sh",
        'echo "dig|$*" >> "$VERIFY_TEST_LOG"',
        'case "$*" in',
        "  '+short NS fixture.test +time=2 +tries=1')",
        '    if [ "$(grep -c "^dig|+short NS " "$VERIFY_TEST_LOG")" -le "$VERIFY_TEST_NS_FAILURES" ]; then',
        '      echo ";; connection timed out; no servers could be reached"; exit 9',
        "    fi",
        "    printf 'ns1.fixture.test.\\nns2.fixture.test.\\n' ;;",
        "  '+short A api-staging.fixture.test @ns'*)",
        '    lookups=$(grep -c "^dig|+short A " "$VERIFY_TEST_LOG")',
        '    if [ "$VERIFY_TEST_PUBLISHED_FROM" -gt 0 ] && [ "$lookups" -ge "$VERIFY_TEST_PUBLISHED_FROM" ]; then',
        `      printf 'fixture-target.fixture.test.\\n${address}\\n'`,
        '      yes 192.0.2.8 | head -n "$VERIFY_TEST_TRAILING"',
        "    fi",
        "    ;;",
        "  *) exit 9 ;;",
        "esac",
      ],
      "bin/curl": '#!/bin/sh\necho "curl|$*" >> "$VERIFY_TEST_LOG"',
      "bin/sleep": '#!/bin/sh\necho "sleep|$*" >> "$VERIFY_TEST_LOG"',
    });
    const { exitCode, stdout, stderr } = await runCapturedProcess(
      ["bash", resolve(root, script), "staging"],
      {
        env: {
          PATH: `${root}/bin:/usr/bin:/bin`,
          VERIFY_TEST_LOG: log,
          VERIFY_TEST_PUBLISHED_FROM: String(publishedFromLookup),
          VERIFY_TEST_NS_FAILURES: String(nsFailures),
          VERIFY_TEST_TRAILING: String(trailing),
        },
      },
    );
    const calls = await readCallLog(log);
    return { exitCode, stdout, stderr, calls };
  } finally {
    await removeDir(root);
  }
}

test("verification waits for the zone's nameservers and pins curl to their answer", async () => {
  // Both nameservers miss on the first two rounds; ns1 answers on the third.
  const result = await verify(5);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.filter((call) => call.startsWith("sleep"))).toHaveLength(
    2,
  );
  expect(
    result.calls.filter((call) => call.startsWith("dig|+short A")),
  ).toEqual(
    [1, 2, 1, 2, 1].map(
      (server) =>
        `dig|+short A ${hostname} @ns${server}.fixture.test. +time=2 +tries=1`,
    ),
  );
  const curl = result.calls.filter((call) => call.startsWith("curl"));
  expect(curl).toHaveLength(1);
  expect(curl[0]).toContain(`--resolve ${hostname}:443:${address} `);
  expect(curl[0]).toEndWith(` https://${hostname}/`);
  expect(result.stdout).toContain(`API responds on https://${hostname}/.`);
});

test("verification fails without calling the API when no nameserver publishes the record", async () => {
  const result = await verify(0);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    `The fixture.test nameservers do not publish ${hostname}`,
  );
  // 24 lookups, with a pause between each.
  expect(result.calls.filter((call) => call.startsWith("sleep"))).toHaveLength(
    23,
  );
  expect(result.calls.some((call) => call.startsWith("curl"))).toBe(false);
});

test("verification names an NS lookup failure instead of waiting for the record", async () => {
  const result = await verify(1, 3);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "Could not look up the fixture.test nameservers",
  );
  const lookup = "dig|+short NS fixture.test +time=2 +tries=1";
  expect(result.calls).toEqual([lookup, "sleep|2", lookup, "sleep|2", lookup]);
});

test("verification retries an NS lookup whose reply was dropped", async () => {
  const result = await verify(1, 1);
  expect(result.exitCode, result.stderr).toBe(0);
  const lookup = "dig|+short NS fixture.test +time=2 +tries=1";
  expect(result.calls.slice(0, 3)).toEqual([lookup, "sleep|2", lookup]);
  expect(result.calls.filter((call) => call.startsWith("curl"))).toHaveLength(
    1,
  );
});

test("verification takes the first address of an answer longer than a pipe holds", async () => {
  const result = await verify(1, 0, 20_000);
  expect(result.exitCode, result.stderr).toBe(0);
  const curl = result.calls.filter((call) => call.startsWith("curl"));
  expect(curl).toHaveLength(1);
  expect(curl[0]).toContain(`--resolve ${hostname}:443:${address} `);
});
