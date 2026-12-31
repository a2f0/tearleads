/**
 * Preflight CLI that validates an external public reviews summary against the
 * closed schema (version 1 or 2) and enforces `REVIEWS_SUMMARY_MAX_AGE_HOURS` on
 * `generatedAt`. Uses only Node built-ins + local TypeScript so it can run
 * before workspace preparation or Terraform applies.
 */

import { loadOptionalReviewsSummary } from "../src/reviews/reviews";

const [summaryPath, maxAgeHoursRaw] = process.argv.slice(2);
if (!summaryPath) {
  console.error(
    "Usage: validateReviewsSummary.ts <summary-path> [max-age-hours]",
  );
  process.exit(1);
}

try {
  await loadOptionalReviewsSummary(summaryPath, maxAgeHoursRaw);
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`ERROR: ${detail}`);
  process.exit(1);
}
