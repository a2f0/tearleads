import { expect, test } from "bun:test";
import {
  createFirstPullPage,
  createPullSyncRequest,
  PULL_LATER_UPDATE_ID,
  resolvePullPlan,
} from "../../../../test/helpers/documentWorkflows/syncPullFixtures";

test("every page counts the updates through the pull's frozen bound", async () => {
  const counted: number[] = [];
  const countThrough = async (sequence: number) => {
    counted.push(sequence);
    return sequence / 2;
  };
  const empty = await resolvePullPlan({
    countUpdatesThrough: countThrough,
    upperBound: null,
  });
  // An empty document has no bound and counts nothing.
  expect(empty?.upperBoundUpdateCount).toBe(0);
  expect(counted).toEqual([]);
  const { nextCursor, page } = await createFirstPullPage({
    countUpdatesThrough: countThrough,
  });
  // A later commit moves the live bound; the continuation keeps the first.
  const next = await resolvePullPlan({
    countUpdatesThrough: countThrough,
    request: createPullSyncRequest({ pullCursor: nextCursor }),
    upperBound: { id: PULL_LATER_UPDATE_ID, sequence: 99 },
  });
  expect(counted).toEqual([42, 42]);
  expect(page.throughUpdateCount).toBe(21);
  expect(next?.upperBoundUpdateCount).toBe(21);
});
