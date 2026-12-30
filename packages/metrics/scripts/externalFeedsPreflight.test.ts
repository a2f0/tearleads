import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  copyRepoPaths,
  METRICS_FEED_FIXTURES,
  METRICS_PREFLIGHT_PATHS,
  seedExternalFeed,
  type TestFeedMode,
  writeExecutableScript,
} from "../src/metricsDeploy.testUtils";

// Nested bash + bun feed validators can exceed Bun's 5s default under CI load.
const TIMEOUT_MS = 15_000;

interface FeedModes {
  readonly reviews?: TestFeedMode;
  readonly ci?: TestFeedMode;
  readonly delivery?: TestFeedMode;
  readonly nightlyProbes?: TestFeedMode;
}

let sharedMatrix: string | null = null;

beforeAll(async () => {
  const matrix = await realpath(
    await mkdtemp(resolve(tmpdir(), "tearleads-feeds-preflight-")),
  );
  const root = resolve(matrix, "checkouts/tearleads");

  await copyRepoPaths(root, [
    ...METRICS_PREFLIGHT_PATHS,
    "packages/metrics/scripts/deployMetrics.sh",
    "scripts/deploy/deployProductionMetrics.sh",
  ]);
  await Promise.all([
    writeExecutableScript(
      resolve(root, "terraform/scripts/common.sh"),
      "load_secrets_env() { :; }\nvalidate_cloudflare_env() { :; }\nvalidate_domain_env() { :; }\nvalidate_tf_state_env() { :; }\n",
    ),
    writeExecutableScript(
      resolve(root, "bin/bun"),
      '#!/bin/sh\ncase "$1" in *validateReviewsSummary.ts|*validateExternalFeed.ts) exec "$REAL_BUN" "$@" ;; esac\nprintf \'{"reviews":"%s","ci":"%s","delivery":"%s","nightly":"%s"}\\n\' "$REVIEWS_SUMMARY_PATH" "$CI_TIMINGS_PATH" "$DELIVERY_SUMMARY_PATH" "$NIGHTLY_PROBES_PATH" > "$FEEDS_ENV_LOG"\n',
    ),
  ]);

  sharedMatrix = matrix;
}, TIMEOUT_MS);

afterAll(async () => {
  if (sharedMatrix) {
    await rm(sharedMatrix, { recursive: true, force: true });
    sharedMatrix = null;
  }
});

async function runDeployFeedsTest(options: {
  readonly args?: readonly string[];
  readonly modes?: FeedModes;
  readonly extraEnv?: Record<string, string>;
}) {
  if (!sharedMatrix) {
    throw new Error("feeds preflight fixture not initialized");
  }
  const matrix = sharedMatrix;
  const root = resolve(matrix, "checkouts/tearleads");
  const envLog = resolve(root, "env.json");
  const modes = options.modes ?? {};
  const seeds: ReadonlyArray<
    readonly [string, TestFeedMode, Record<string, unknown>]
  > = [
    [
      "matrix-artifacts/reviews/summary.json",
      modes.reviews ?? "fresh",
      METRICS_FEED_FIXTURES.reviews,
    ],
    [
      "matrix-artifacts/tearleads/ci-timings.json",
      modes.ci ?? "fresh",
      METRICS_FEED_FIXTURES.ci,
    ],
    [
      "matrix-artifacts/tearleads/delivery.json",
      modes.delivery ?? "fresh",
      METRICS_FEED_FIXTURES.delivery,
    ],
    [
      "matrix-artifacts/tearleads/nightly-probes.json",
      modes.nightlyProbes ?? "missing",
      METRICS_FEED_FIXTURES.nightlyProbes,
    ],
  ];
  await Promise.all([
    rm(envLog, { force: true }),
    ...seeds.map(([rel]) => rm(resolve(matrix, rel), { force: true })),
  ]);
  for (const [rel, mode, fixture] of seeds) {
    await seedExternalFeed(resolve(matrix, rel), mode, fixture);
  }

  const proc = Bun.spawn(
    [
      "bash",
      "./checkouts/tearleads/scripts/deploy/deployProductionMetrics.sh",
      "--skip-terraform",
      ...(options.args ?? []),
    ],
    {
      cwd: matrix,
      env: {
        PATH: `${root}/bin:/usr/bin:/bin`,
        REAL_BUN: process.execPath,
        FEEDS_ENV_LOG: envLog,
        TF_VAR_cloudflare_api_token: "fixture-token",
        TF_VAR_cloudflare_account_id: "fixture-account",
        ...options.extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  const seen = (await Bun.file(envLog).exists())
    ? (JSON.parse(await Bun.file(envLog).text()) as {
        readonly reviews: string;
        readonly ci: string;
        readonly delivery: string;
        readonly nightly: string;
      })
    : null;
  return { exitCode, stderr, seen, matrix };
}

test(
  "deployMetrics resolves and validates ci and delivery fail-closed and honors --without-* overrides",
  async () => {
    const ok = await runDeployFeedsTest({});
    expect(ok.exitCode, ok.stderr).toBe(0);
    expect(ok.seen).toEqual({
      reviews: `${ok.matrix}/matrix-artifacts/reviews/summary.json`,
      ci: `${ok.matrix}/matrix-artifacts/tearleads/ci-timings.json`,
      delivery: `${ok.matrix}/matrix-artifacts/tearleads/delivery.json`,
      nightly: "",
    });

    const missingCi = await runDeployFeedsTest({ modes: { ci: "missing" } });
    expect(missingCi.exitCode).toBe(1);
    expect(missingCi.stderr).toContain("CI timings summary not found");
    expect(missingCi.seen).toBeNull();

    const missingDelivery = await runDeployFeedsTest({
      modes: { delivery: "missing" },
    });
    expect(missingDelivery.exitCode).toBe(1);
    expect(missingDelivery.stderr).toContain("Delivery summary not found");
    expect(missingDelivery.seen).toBeNull();

    const withoutBoth = await runDeployFeedsTest({
      args: ["--without-ci", "--without-delivery"],
      modes: { ci: "missing", delivery: "missing" },
      extraEnv: {
        CI_TIMINGS_PATH: "/tmp/should-be-cleared.json",
        DELIVERY_SUMMARY_PATH: "/tmp/should-be-cleared.json",
      },
    });
    expect(withoutBoth.exitCode, withoutBoth.stderr).toBe(0);
    expect(withoutBoth.seen?.ci).toBe("");
    expect(withoutBoth.seen?.delivery).toBe("");
  },
  TIMEOUT_MS,
);

test(
  "deployMetrics rejects stale, malformed, or invalid JSON for ci and delivery and supports --verified-*",
  async () => {
    const staleCi = await runDeployFeedsTest({ modes: { ci: "stale" } });
    expect(staleCi.exitCode).toBe(1);
    expect(staleCi.stderr).toContain("is stale");

    const staleDeliveryGen = await runDeployFeedsTest({
      modes: { delivery: "stale-generated-at" },
    });
    expect(staleDeliveryGen.exitCode).toBe(1);
    expect(staleDeliveryGen.stderr).toContain("is stale");

    const malformedCi = await runDeployFeedsTest({
      modes: { ci: "malformed" },
    });
    expect(malformedCi.exitCode).toBe(1);
    expect(malformedCi.stderr).toContain("Unexpected field");

    const badJsonDelivery = await runDeployFeedsTest({
      modes: { delivery: "invalid-json" },
    });
    expect(badJsonDelivery.exitCode).toBe(1);
    expect(badJsonDelivery.seen).toBeNull();

    // Verified overrides skip freshness while still enforcing closed schema.
    const verifiedStale = await runDeployFeedsTest({
      args: [
        "--verified-ci-summary",
        "matrix-artifacts/tearleads/ci-timings.json",
        "--verified-delivery-summary",
        "matrix-artifacts/tearleads/delivery.json",
      ],
      modes: { ci: "stale-generated-at", delivery: "stale-generated-at" },
    });
    expect(verifiedStale.exitCode, verifiedStale.stderr).toBe(0);
    expect(verifiedStale.seen?.ci).toBe(
      `${verifiedStale.matrix}/matrix-artifacts/tearleads/ci-timings.json`,
    );

    const verifiedMalformed = await runDeployFeedsTest({
      args: [
        "--verified-ci-summary",
        "matrix-artifacts/tearleads/ci-timings.json",
      ],
      modes: { ci: "malformed" },
    });
    expect(verifiedMalformed.exitCode).toBe(1);
    expect(verifiedMalformed.stderr).toContain("Unexpected field");
  },
  TIMEOUT_MS,
);

test(
  "nightly-probes is optional when absent, validated when present or explicit, and skipped with --without-nightly-probes",
  async () => {
    const presentFresh = await runDeployFeedsTest({
      modes: { nightlyProbes: "fresh" },
    });
    expect(presentFresh.exitCode, presentFresh.stderr).toBe(0);
    expect(presentFresh.seen?.nightly).toBe(
      `${presentFresh.matrix}/matrix-artifacts/tearleads/nightly-probes.json`,
    );

    const presentBadJson = await runDeployFeedsTest({
      modes: { nightlyProbes: "invalid-json" },
    });
    expect(presentBadJson.exitCode).toBe(1);
    expect(presentBadJson.seen).toBeNull();

    const presentMalformed = await runDeployFeedsTest({
      modes: { nightlyProbes: "malformed" },
    });
    expect(presentMalformed.exitCode).toBe(1);
    expect(presentMalformed.stderr).toContain("Unexpected field");
    expect(presentMalformed.seen).toBeNull();

    const presentStale = await runDeployFeedsTest({
      modes: { nightlyProbes: "stale-generated-at" },
    });
    expect(presentStale.exitCode).toBe(1);
    expect(presentStale.stderr).toContain("is stale");

    const explicitMissing = await runDeployFeedsTest({
      modes: { nightlyProbes: "missing" },
      extraEnv: { NIGHTLY_PROBES_PATH: "/nonexistent/nightly-probes.json" },
    });
    expect(explicitMissing.exitCode).toBe(1);
    expect(explicitMissing.stderr).toContain("Nightly probes summary");

    const optedOut = await runDeployFeedsTest({
      args: ["--without-nightly-probes"],
      modes: { nightlyProbes: "invalid-json" },
      extraEnv: { NIGHTLY_PROBES_PATH: "/nonexistent/nightly-probes.json" },
    });
    expect(optedOut.exitCode, optedOut.stderr).toBe(0);
    expect(optedOut.seen?.nightly).toBe("");
  },
  TIMEOUT_MS,
);
