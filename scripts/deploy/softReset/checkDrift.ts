import { validateResourceDrift } from "./softResetDrift";

// Reads `terraform show -json <plan>` and asks whether a soft reset would accept
// the drift in it. It contacts nothing and prints no values from the plan.
const [stack, ...extra] = process.argv.slice(2);
if ((stack !== "postgres" && stack !== "storage") || extra.length > 0) {
  console.error("Usage: checkDrift.ts <postgres|storage> < plan.json");
  process.exit(2);
}
const plan: {
  resource_changes?: unknown;
  resource_drift?: unknown;
} | null = await Bun.stdin.json().catch(() => null);
// A failed `show` prints nothing, and without a plan path it prints the state,
// which has no planned changes.
if (!plan || !Array.isArray(plan.resource_changes)) {
  console.error("Expected the JSON of a saved plan.");
  process.exit(2);
}
try {
  validateResourceDrift(plan.resource_drift, stack);
  console.log(`A soft reset accepts the drift in ${stack}.`);
} catch {
  console.error(`A soft reset refuses the drift in ${stack}.`);
  process.exit(1);
}
