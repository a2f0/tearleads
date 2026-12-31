/**
 * Preflight CLI that validates an external metrics feed (`reviews`, `ci`,
 * `delivery`, or `nightly-probes`) against its closed schema and enforces
 * `max-age-hours` on `generatedAt` when provided.
 */

import {
  loadOptionalCiTimingsSummary,
  loadOptionalDeliverySummary,
} from "../src/delivery/ciDelivery";
import { loadOptionalNightlyProbes } from "../src/probes/nightlyProbes";
import { loadOptionalReviewsSummary } from "../src/reviews/reviews";

const [feed, feedPath, maxAgeHoursRaw] = process.argv.slice(2);
if (!feed || !feedPath) {
  console.error(
    "Usage: validateExternalFeed.ts <reviews|ci|delivery|nightly-probes> <feed-path> [max-age-hours]",
  );
  process.exit(1);
}

try {
  switch (feed) {
    case "reviews":
      await loadOptionalReviewsSummary(feedPath, maxAgeHoursRaw);
      break;
    case "ci":
      await loadOptionalCiTimingsSummary(feedPath, maxAgeHoursRaw);
      break;
    case "delivery":
      await loadOptionalDeliverySummary(feedPath, maxAgeHoursRaw);
      break;
    case "nightly-probes":
      await loadOptionalNightlyProbes(feedPath, maxAgeHoursRaw);
      break;
    default:
      throw new Error(`Unsupported external feed '${feed}'`);
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`ERROR: ${detail}`);
  process.exit(1);
}
