import { chmod, cp, mkdir, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../..");

async function loadMetricsFixture(
  name: string,
): Promise<Record<string, unknown>> {
  return JSON.parse(
    await Bun.file(
      resolve(repoRoot, "packages/metrics/src/fixtures", name),
    ).text(),
  ) as Record<string, unknown>;
}

export const reviewsFixtureSummary = await loadMetricsFixture(
  "reviewsSummary.json",
);
const ciFixtureSummary = await loadMetricsFixture("ciTimings.json");
const deliveryFixtureSummary = await loadMetricsFixture("deliverySummary.json");

const PREFLIGHT_SCRIPTS = [
  "checkExternalFeed.sh",
  "checkReviewsSummary.sh",
  "externalFeeds.sh",
  "validateExternalFeed.ts",
  "validateReviewsSummary.ts",
].map((name) => `packages/metrics/scripts/${name}`);

const PREFLIGHT_READERS = [
  "delivery/ciDelivery.ts",
  "delivery/ciDeliveryTypes.ts",
  "delivery/ciTimings.ts",
  "probes/nightlyProbes.ts",
  "probes/nightlyProbesRegressions.ts",
  "probes/nightlyProbesTypes.ts",
  "recordReaders.ts",
  "reviews/reviews.ts",
  "reviews/reviewsFields.ts",
  "reviews/reviewsTypes.ts",
  "reviews/reviewsV2.ts",
].map((name) => `packages/metrics/src/${name}`);

export async function seedMetricsFeedsPreflight(
  matrix: string,
  root: string,
  options: { readonly withReviews?: boolean } = {},
): Promise<{
  readonly summaryPath: string;
  readonly ciPath: string;
  readonly deliveryPath: string;
}> {
  for (const rel of [...PREFLIGHT_SCRIPTS, ...PREFLIGHT_READERS]) {
    await mkdir(dirname(resolve(root, rel)), { recursive: true });
    await cp(resolve(repoRoot, rel), resolve(root, rel));
  }
  for (const bin of ["checkExternalFeed.sh", "checkReviewsSummary.sh"]) {
    await chmod(resolve(root, "packages/metrics/scripts", bin), 0o755);
  }
  const realMatrix = await realpath(matrix);
  const nowIso = new Date().toISOString();
  const artifactsRoot = resolve(realMatrix, "matrix-artifacts");
  const summaryPath = resolve(artifactsRoot, "reviews/summary.json");
  const ciPath = resolve(artifactsRoot, "tearleads/ci-timings.json");
  const deliveryPath = resolve(artifactsRoot, "tearleads/delivery.json");
  const entries: ReadonlyArray<
    readonly [string, Record<string, unknown>, boolean]
  > = [
    [summaryPath, reviewsFixtureSummary, options.withReviews ?? true],
    [ciPath, ciFixtureSummary, true],
    [deliveryPath, deliveryFixtureSummary, true],
  ];
  for (const [target, fixture, include] of entries) {
    if (!include) continue;
    await mkdir(dirname(target), { recursive: true });
    await Bun.write(
      target,
      JSON.stringify({ ...fixture, generatedAt: nowIso }),
    );
  }
  return { summaryPath, ciPath, deliveryPath };
}
