import { expect, test } from "bun:test";
import { join } from "node:path";
import { bucketLocationDrift } from "./softResetDrift.testUtils";

function check(args: readonly string[], plan: unknown) {
  return checkText(args, JSON.stringify(plan));
}

function checkText(args: readonly string[], text: string) {
  const child = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "checkDrift.ts"), ...args],
    {
      stderr: "pipe",
      stdin: Buffer.from(text),
      stdout: "pipe",
    },
  );
  return {
    exitCode: child.exitCode,
    output: `${child.stdout}${child.stderr}`.trim(),
  };
}

const roleDrift = {
  address: "planetscale_postgres_branch_role.runtime",
  change: {
    actions: ["update"],
    after: { id: "role", password: "hidden", ttl: null },
    before: { id: "role", password: "hidden", ttl: 0 },
  },
  mode: "managed",
};

const planWith = (...drift: unknown[]) => ({
  resource_changes: [],
  resource_drift: drift,
});

test("the drift check answers as a soft reset would, without showing values", () => {
  const accepts = (stack: string) => ({
    exitCode: 0,
    output: `A soft reset accepts the drift in ${stack}.`,
  });
  const refuses = (stack: string) => ({
    exitCode: 1,
    output: `A soft reset refuses the drift in ${stack}.`,
  });
  expect(check(["postgres"], planWith())).toEqual(accepts("postgres"));
  expect(check(["postgres"], planWith(roleDrift))).toEqual(refuses("postgres"));
  // Each stack has its own exceptions.
  const location = planWith(bucketLocationDrift());
  expect(check(["storage"], location)).toEqual(accepts("storage"));
  expect(check(["postgres"], location)).toEqual(refuses("postgres"));
});

test("the drift check needs a saved plan, not the state or nothing", () => {
  expect(check(["postgres"], { values: {} }).exitCode).toBe(2);
  expect(checkText(["postgres"], "").exitCode).toBe(2);
});

test("the drift check needs a stack that a soft reset covers", () => {
  expect(check(["website"], planWith()).exitCode).toBe(2);
  expect(check([], planWith()).exitCode).toBe(2);
  // The plan comes on standard input, not as a path.
  expect(check(["postgres", "plan.json"], planWith()).exitCode).toBe(2);
});
