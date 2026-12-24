import { expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../..");
const script = "packages/api/scripts/verifyApi.sh";
const hostname = "api-staging.fixture.test";
const address = "192.0.2.7";

async function writeExecutable(path: string, source: string) {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, source);
  await chmod(path, 0o755);
}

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
  const root = await mkdtemp(resolve(tmpdir(), "tearleads-api-verify-"));
  const log = resolve(root, "calls.log");
  try {
    await mkdir(dirname(resolve(root, script)), { recursive: true });
    await cp(resolve(repoRoot, script), resolve(root, script));
    await writeExecutable(
      resolve(root, "terraform/scripts/common.sh"),
      [
        "load_secrets_env() { export TF_VAR_domain=fixture.test; }",
        "validate_domain_env() { :; }",
        'tier_api_hostname() { echo "api-$1.$TF_VAR_domain"; }',
      ].join("\n"),
    );
    await writeExecutable(
      resolve(root, "bin/dig"),
      [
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
      ].join("\n"),
    );
    for (const command of ["curl", "sleep"])
      await writeExecutable(
        resolve(root, "bin", command),
        `#!/bin/sh\necho "${command}|$*" >> "$VERIFY_TEST_LOG"\n`,
      );
    const child = Bun.spawn(["bash", resolve(root, script), "staging"], {
      env: {
        PATH: `${root}/bin:/usr/bin:/bin`,
        VERIFY_TEST_LOG: log,
        VERIFY_TEST_PUBLISHED_FROM: String(publishedFromLookup),
        VERIFY_TEST_NS_FAILURES: String(nsFailures),
        VERIFY_TEST_TRAILING: String(trailing),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const calls = (await readFile(log, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean);
    return { exitCode, stdout, stderr, calls };
  } finally {
    await rm(root, { recursive: true, force: true });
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
