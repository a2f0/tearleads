import { expect, test } from "bun:test";
import type { SQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import { openSeedAccountDatabases } from "./browserSeedAccounts";

interface InitOptions {
  readonly cipher: string;
  readonly dbName: string;
  readonly key: string;
  readonly persistence: string;
}

/** A runtime whose database never opens, recording how it was asked to. */
function refusingRuntime(inits: InitOptions[], destroyed: string[]) {
  let next = 0;
  return (): SQLiteRuntime => {
    next += 1;
    const id = `runtime-${next}`;
    // Only `init`, `id`, and `destroy` are reached before init fails.
    return {
      client: {
        init: async (options: InitOptions) => {
          inits.push(options);
          throw new Error("init refused");
        },
      },
      destroy: () => destroyed.push(id),
      id,
    } as unknown as SQLiteRuntime;
  };
}

test("each seed account database is in memory under a key of its own, and a failed open destroys its runtime", async () => {
  const inits: InitOptions[] = [];
  const destroyed: string[] = [];
  const open = openSeedAccountDatabases(refusingRuntime(inits, destroyed));

  await expect(open()).rejects.toThrow("init refused");
  await expect(open()).rejects.toThrow("init refused");

  expect(destroyed).toEqual(["runtime-1", "runtime-2"]);
  expect(inits).toHaveLength(2);
  for (const options of inits) {
    expect(options).toMatchObject({
      cipher: "chacha20",
      persistence: "memory",
    });
    expect(options.dbName).toStartWith("seed-account-");
    // 32 random bytes, base64-encoded.
    expect(atob(options.key)).toHaveLength(32);
  }
  const [first, second] = inits;
  expect(first?.dbName).not.toBe(second?.dbName);
  expect(first?.key).not.toBe(second?.key);
});
