import { chmod, cp, mkdir, utimes } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isRecord } from "./recordReaders";

const METRICS_REPO_ROOT = resolve(import.meta.dir, "../../..");

async function loadFixture(name: string): Promise<Record<string, unknown>> {
  const text = await Bun.file(
    resolve(import.meta.dir, "fixtures", name),
  ).text();
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in fixture ${name}`);
  }
  return parsed;
}

export const METRICS_FEED_FIXTURES = {
  reviews: await loadFixture("reviewsSummary.json"),
  ci: await loadFixture("ciTimings.json"),
  delivery: await loadFixture("deliverySummary.json"),
  nightlyProbes: await loadFixture("nightlyProbes.json"),
} as const;

export const METRICS_PREFLIGHT_PATHS = [
  "packages/metrics/scripts/checkExternalFeed.sh",
  "packages/metrics/scripts/checkReviewsSummary.sh",
  "packages/metrics/scripts/externalFeeds.sh",
  "packages/metrics/scripts/validateExternalFeed.ts",
  "packages/metrics/scripts/validateReviewsSummary.ts",
  "packages/metrics/src/delivery/ciDelivery.ts",
  "packages/metrics/src/delivery/ciDeliveryTypes.ts",
  "packages/metrics/src/delivery/ciTimings.ts",
  "packages/metrics/src/probes/nightlyProbes.ts",
  "packages/metrics/src/probes/nightlyProbesRegressions.ts",
  "packages/metrics/src/probes/nightlyProbesTypes.ts",
  "packages/metrics/src/recordReaders.ts",
  "packages/metrics/src/reviews/reviews.ts",
  "packages/metrics/src/reviews/reviewsFields.ts",
  "packages/metrics/src/reviews/reviewsTypes.ts",
  "packages/metrics/src/reviews/reviewsV2.ts",
] as const;

export type TestFeedMode =
  | "fresh"
  | "missing"
  | "stale"
  | "stale-generated-at"
  | "malformed"
  | "invalid-json";

export async function writeExecutableScript(
  path: string,
  source: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, source);
  await chmod(path, 0o755);
}

export async function copyRepoPaths(
  destRoot: string,
  relativePaths: readonly string[],
): Promise<void> {
  for (const rel of relativePaths) {
    await mkdir(dirname(resolve(destRoot, rel)), { recursive: true });
    await cp(resolve(METRICS_REPO_ROOT, rel), resolve(destRoot, rel), {
      recursive: true,
      filter: (source) => !source.includes("/.terraform"),
    });
  }
}

export async function seedExternalFeed(
  targetPath: string,
  mode: TestFeedMode,
  fixture: Record<string, unknown>,
): Promise<void> {
  if (mode === "missing") return;
  await mkdir(dirname(targetPath), { recursive: true });
  const generatedAt =
    mode === "stale-generated-at"
      ? new Date(Date.now() - 48 * 3_600_000).toISOString()
      : new Date().toISOString();
  const payload =
    mode === "invalid-json"
      ? "{not-valid-json"
      : mode === "malformed"
        ? JSON.stringify({ ...fixture, generatedAt, extraField: true })
        : JSON.stringify({ ...fixture, generatedAt });
  await Bun.write(targetPath, payload);
  if (mode === "stale") {
    const old = new Date(Date.now() - 48 * 3_600_000);
    await utimes(targetPath, old, old);
  }
}
