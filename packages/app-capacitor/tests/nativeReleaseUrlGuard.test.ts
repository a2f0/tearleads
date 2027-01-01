import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { REPO_ROOT, runSourcedScript } from "./support/shellScriptTestKit";

const nativeReleaseScript = resolve(
  REPO_ROOT,
  "scripts/release/nativeRelease.sh",
);

async function nativeDefaultApi(tier: "production" | "staging") {
  const { exitCode, stderr, stdout } = await runSourcedScript(
    nativeReleaseScript,
    'native_release_default_api "$2"',
    tier,
  );
  expect(exitCode, stderr).toBe(0);
  return stdout.trim();
}

function runTierHostGuard(
  name: "VITE_API_BASE_URL" | "VITE_WS_URL",
  tier: "production" | "staging",
  url: string,
) {
  return runSourcedScript(
    nativeReleaseScript,
    'native_release_require_tier_host "$2" "$3" "$4"',
    name,
    tier,
    url,
  );
}

function runTierHostGuards(
  name: Parameters<typeof runTierHostGuard>[0],
  tier: Parameters<typeof runTierHostGuard>[1],
  urls: ReadonlyArray<string>,
) {
  return Promise.all(urls.map((url) => runTierHostGuard(name, tier, url)));
}

describe("native release URL guards", () => {
  test("uses tier-specific API defaults", async () => {
    await expect(nativeDefaultApi("production")).resolves.toBe(
      "https://api.tearleads.com",
    );
    await expect(nativeDefaultApi("staging")).resolves.toBe(
      "https://api-staging.tearleads.com",
    );
  });

  test("rejects cross-tier and deceptive hosts", async () => {
    const stagingWrong = await runTierHostGuards(
      "VITE_API_BASE_URL",
      "staging",
      [
        "https://api.tearleads.com/",
        "https://api.tearleads.com:443",
        "https://API.tearleads.com",
        "https://api.tearleads.com/v1",
      ],
    );
    const productionWrong = await runTierHostGuard(
      "VITE_API_BASE_URL",
      "production",
      "https://api-staging.tearleads.com",
    );
    const stagingSocketWrong = await runTierHostGuard(
      "VITE_WS_URL",
      "staging",
      "wss://api.tearleads.com/v1/events",
    );
    const deceptiveStagingSockets = await runTierHostGuards(
      "VITE_WS_URL",
      "staging",
      [
        "wss://tearleads.com.example/socket",
        "wss://evil.example#@api-staging.tearleads.com",
        "wss://evil.example?next=@api-staging.tearleads.com",
      ],
    );
    const stagingUnknown = await runTierHostGuard(
      "VITE_API_BASE_URL",
      "staging",
      "https://tearleads.com",
    );

    for (const result of stagingWrong) {
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("must use api-staging.tearleads.com");
    }
    expect(productionWrong.exitCode).toBe(1);
    expect(productionWrong.stderr).toContain("must use api.tearleads.com");
    expect(stagingSocketWrong.exitCode).toBe(1);
    expect(stagingSocketWrong.stderr).toContain("VITE_WS_URL");
    for (const result of deceptiveStagingSockets) {
      expect(result.exitCode).toBe(1);
    }
    expect(stagingUnknown.exitCode).toBe(1);
  });

  test("requires secure schemes even on the correct tier host", async () => {
    const insecureApi = await runTierHostGuard(
      "VITE_API_BASE_URL",
      "staging",
      "http://api-staging.tearleads.com",
    );
    const insecureSocket = await runTierHostGuard(
      "VITE_WS_URL",
      "staging",
      "ws://api-staging.tearleads.com/socket",
    );

    expect(insecureApi.exitCode).toBe(1);
    expect(insecureApi.stderr).toContain("secure release scheme");
    expect(insecureSocket.exitCode).toBe(1);
    expect(insecureSocket.stderr).toContain("secure release scheme");
  });

  test("accepts selected-tier URLs and an omitted WebSocket URL", async () => {
    const results = await Promise.all([
      runTierHostGuard(
        "VITE_API_BASE_URL",
        "staging",
        "https://api-staging.tearleads.com",
      ),
      runTierHostGuard(
        "VITE_WS_URL",
        "staging",
        "wss://api-staging.tearleads.com/events",
      ),
      runTierHostGuard(
        "VITE_WS_URL",
        "production",
        "wss://api.tearleads.com/events",
      ),
      runTierHostGuard("VITE_WS_URL", "staging", ""),
    ]);

    for (const result of results) {
      expect(result.exitCode).toBe(0);
    }
  });
});
