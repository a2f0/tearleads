import { expect, test } from "bun:test";
import { createExecSql } from "../sqlExec";
import {
  createSqlTableReadCache,
  readSqlTableEpoch,
} from "./sqlTableReadCache";

test("failed transaction statements and COMMIT timeouts invalidate sqlTableReadCache", async () => {
  let failNext = false;
  const execSql = createExecSql({
    exec: async ({ sql }) => {
      if (failNext) {
        failNext = false;
        throw new Error("Timed out waiting for the database owner tab.");
      }
      void sql;
      return { rows: [] };
    },
  });

  const cache = createSqlTableReadCache<string>("trusted_user_identity_pins");
  const initialEpoch = readSqlTableEpoch(execSql, "trusted_user_identity_pins");
  cache.set(execSql, initialEpoch, "user-1", "pin-1", false);
  expect(cache.get(execSql, "user-1", false)).toEqual({
    hit: true,
    value: "pin-1",
  });

  // 1. A failed statement inside an open transaction bumps read-cache epochs.
  await execSql("BEGIN IMMEDIATE");
  failNext = true;
  await expect(execSql("SELECT 1")).rejects.toThrow("Timed out");
  const afterMidTxFail = readSqlTableEpoch(
    execSql,
    "trusted_user_identity_pins",
  );
  expect(afterMidTxFail).toBeGreaterThan(initialEpoch);

  // 2. A failed/timed-out COMMIT also bumps read-cache epochs so uncommitted or
  //    uncertain transaction results cannot remain cached.
  cache.set(execSql, afterMidTxFail, "user-1", "pin-2", false);
  failNext = true;
  await expect(execSql("COMMIT")).rejects.toThrow("Timed out");
  const afterCommitFail = readSqlTableEpoch(
    execSql,
    "trusted_user_identity_pins",
  );
  expect(afterCommitFail).toBeGreaterThan(afterMidTxFail);
  await execSql("ROLLBACK");
  expect(cache.get(execSql, "user-1", false)).toEqual({
    epoch: expect.any(Number),
    hit: false,
  });
});
