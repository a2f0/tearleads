import { validateResourceDrift } from "./softResetDrift";

// Reads `terraform show -json <plan>` and asks whether a soft reset would accept
// the drift in it. It contacts nothing and prints no values from the plan.
const stack = process.argv[2];
if (stack !== "postgres" && stack !== "storage") {
  console.error("Usage: checkDrift.ts <postgres|storage> < plan.json");
  process.exit(2);
}
const plan: { resource_drift?: unknown } = await Bun.stdin.json();
try {
  validateResourceDrift(plan.resource_drift, stack);
  console.log(`A soft reset accepts the drift in ${stack}.`);
} catch {
  console.error(`A soft reset refuses the drift in ${stack}.`);
  process.exit(1);
}
