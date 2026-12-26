import { expect, test } from "bun:test";
import {
  createHeldContainerQueriesHarness,
  flushAsyncRouting,
} from "../../test/helpers/realtime/gatewayFixtures";

test("a reconnect marks running queries stale so later runs re-query", async () => {
  const { calls, held, installed, queries, run } =
    createHeldContainerQueriesHarness();
  const first = run("first");
  await flushAsyncRouting();
  queries.markAllStale();
  const second = run("second");
  await flushAsyncRouting();
  // The second run awaits the stale query instead of sharing it.
  expect(calls()).toBe(1);
  expect(installed).toEqual([]);
  held.resolve();
  await Promise.all([first, second]);
  expect(calls()).toBe(2);
  expect(installed).toEqual(["first", "second"]);
});

test("a declaration after an overflow awaits the query and re-queries", async () => {
  const { calls, held, installed, queries, run } =
    createHeldContainerQueriesHarness();
  const first = run("first");
  await flushAsyncRouting();
  // One past the 10,000-change observation cap overflows the running query.
  for (let index = 0; index <= 10_000; index++)
    queries.invalidate(`unrelated-${index}`);
  const second = run("second");
  await flushAsyncRouting();
  // The second run awaits the overflowed query instead of sharing it.
  expect(calls()).toBe(1);
  held.resolve();
  // The reader that saw the flood is still refused.
  await expect(first).rejects.toThrow(
    "Too many pending container access changes",
  );
  await second;
  expect(calls()).toBe(2);
  expect(installed).toEqual(["second"]);
});

test("a stale query that then overflows refuses its waiting reader", async () => {
  const { calls, held, queries, run } = createHeldContainerQueriesHarness();
  const first = run();
  await flushAsyncRouting();
  queries.markAllStale();
  for (let index = 0; index <= 10_000; index++)
    queries.invalidate(`unrelated-${index}`);
  held.resolve();
  // The overflow outranks the reconnect: the reader is refused, not retried.
  await expect(first).rejects.toThrow(
    "Too many pending container access changes",
  );
  expect(calls()).toBe(1);
});

test("a timed-out query is awaited but never reused by a later run", async () => {
  // The second run below gets the same allowance as the first, which has to
  // time out. It needs room for a slow runner: at 5 ms the second run timed
  // out too before the held query settled.
  const { calls, held, installed, run } =
    createHeldContainerQueriesHarness(250);
  await expect(run("first")).rejects.toThrow(
    "Container authorization timed out",
  );
  expect(calls()).toBe(1);
  const second = run("second");
  held.resolve();
  await second;
  expect(calls()).toBe(2);
  expect(installed).toEqual(["second"]);
});
