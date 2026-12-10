import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  createRetryableSQLiteRuntimeFactory,
  createReusableSQLiteRuntimeFactory,
} from "../../../test/helpers/databaseRuntimeFactories";
import {
  logSQLiteRuntimeReuseUnavailable,
  resetSQLiteRuntimeDatabase,
  SQLiteRuntimeResetError,
} from "./sqliteRuntimeRetention";

afterEach(() => {
  mock.restore();
});

test("logs when an opted-in live runtime loses renewal capability", () => {
  const runtime = createRetryableSQLiteRuntimeFactory().createSQLiteRuntime();
  const logs: string[] = [];

  logSQLiteRuntimeReuseUnavailable(true, runtime, (message) => {
    logs.push(message);
  });

  expect(logs).toEqual([
    "Database worker reuse was requested, but the live runtime no longer supports renewClient; terminating it instead.",
  ]);
});

test("a close timeout terminates instead of reusing an open database", async () => {
  const runtimeFactory = createReusableSQLiteRuntimeFactory({
    deferClose: true,
  });
  const runtime = runtimeFactory.createSQLiteRuntime();

  await expect(
    resetSQLiteRuntimeDatabase(runtime, "close", 1),
  ).rejects.toBeInstanceOf(SQLiteRuntimeResetError);
  expect(runtimeFactory.getStats()).toMatchObject({
    closeCount: 1,
    renewCount: 0,
    terminateCount: 1,
  });
});

test("a delete failure terminates instead of retaining an unpurged worker", async () => {
  const runtimeFactory = createReusableSQLiteRuntimeFactory({
    deleteError: new Error("planned delete failure"),
  });
  const runtime = runtimeFactory.createSQLiteRuntime();

  await expect(
    resetSQLiteRuntimeDatabase(runtime, "delete"),
  ).rejects.toBeInstanceOf(SQLiteRuntimeResetError);
  expect(runtimeFactory.getStats()).toMatchObject({
    clientDeleteCount: 1,
    renewCount: 0,
    terminateCount: 1,
  });
});

test("delete defaults to a longer reset timeout than close so large OPFS wipes can finish", async () => {
  const recordedDelays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof delay === "number") {
      recordedDelays.push(delay);
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof globalThis.setTimeout);

  const closeFactory = createReusableSQLiteRuntimeFactory();
  await resetSQLiteRuntimeDatabase(closeFactory.createSQLiteRuntime(), "close");
  const closeDelays = [...recordedDelays];
  recordedDelays.length = 0;

  const deleteFactory = createReusableSQLiteRuntimeFactory();
  await resetSQLiteRuntimeDatabase(
    deleteFactory.createSQLiteRuntime(),
    "delete",
  );
  const deleteDelays = [...recordedDelays];

  expect(closeDelays).toContain(1_000);
  expect(deleteDelays).toContain(10_000);
  expect(deleteDelays).not.toContain(1_000);
});
