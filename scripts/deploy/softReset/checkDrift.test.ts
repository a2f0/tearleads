import { expect, test } from "bun:test";
import { join } from "node:path";

function check(args: readonly string[], plan: unknown) {
  const child = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "checkDrift.ts"), ...args],
    {
      stderr: "pipe",
      stdin: Buffer.from(JSON.stringify(plan)),
      stdout: "pipe",
    },
  );
  return {
    exitCode: child.exitCode,
    output: `${child.stdout}${child.stderr}`.trim(),
  };
}

const roleDrift = {
  resource_drift: [
    {
      address: "planetscale_postgres_branch_role.runtime",
      change: {
        actions: ["update"],
        after: { id: "role", password: "hidden", ttl: null },
        before: { id: "role", password: "hidden", ttl: 0 },
      },
      mode: "managed",
    },
  ],
};

test("the drift check answers as a soft reset would, without showing values", () => {
  expect(check(["postgres"], {})).toEqual({
    exitCode: 0,
    output: "A soft reset accepts the drift in postgres.",
  });
  expect(check(["postgres"], roleDrift)).toEqual({
    exitCode: 1,
    output: "A soft reset refuses the drift in postgres.",
  });
});

test("the drift check needs a stack that a soft reset covers", () => {
  expect(check(["website"], {}).exitCode).toBe(2);
  expect(check([], {}).exitCode).toBe(2);
});
