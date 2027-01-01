import { expect, test } from "bun:test";
import { createTestBlobRow } from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import {
  INITIAL_BLOB_INFO_FETCH_STATE,
  transitionBlobInfoFetch,
} from "./blobListFetchMachine";

test("blobListFetchMachine starts loading from idle, stays quiet on same-key empty refresh, and loads on new empty query", () => {
  const loading = transitionBlobInfoFetch(INITIAL_BLOB_INFO_FETCH_STATE, {
    requestKey: "q1",
    type: "start",
  });
  expect(loading.status).toBe("loading");
  expect(loading.list.isLoading).toBe(true);
  expect(
    transitionBlobInfoFetch(loading, { requestKey: "q1", type: "start" }),
  ).toBe(loading);

  const emptySettled = transitionBlobInfoFetch(loading, {
    offset: 0,
    requestKey: "q1",
    rows: [],
    totalCount: 0,
    type: "settled",
  });
  expect(emptySettled.status).toBe("settled");
  expect(emptySettled.list.isLoading).toBe(false);

  // Same-key background refresh on an empty list stays settled without flashing loading.
  expect(
    transitionBlobInfoFetch(emptySettled, { requestKey: "q1", type: "start" }),
  ).toBe(emptySettled);
  expect(
    transitionBlobInfoFetch(emptySettled, {
      offset: 0,
      requestKey: "q1",
      rows: [],
      totalCount: 0,
      type: "settled",
    }),
  ).toBe(emptySettled);

  // A new query while empty enters loading.
  const nextQueryLoading = transitionBlobInfoFetch(emptySettled, {
    requestKey: "q2",
    type: "start",
  });
  expect(nextQueryLoading.status).toBe("loading");
  expect(nextQueryLoading.list.isLoading).toBe(true);
});

test("blobListFetchMachine retains non-empty rows across start, updates changed same-key settles, and retries after failure", () => {
  const firstRow = createTestBlobRow();
  const populated = transitionBlobInfoFetch(INITIAL_BLOB_INFO_FETCH_STATE, {
    offset: 0,
    requestKey: "q1",
    rows: [firstRow],
    totalCount: 1,
    type: "settled",
  });
  expect(
    transitionBlobInfoFetch(populated, { requestKey: "q2", type: "start" }),
  ).toBe(populated);

  // Same key with changed row metadata produces a new state with the updated row.
  const updated = transitionBlobInfoFetch(populated, {
    offset: 0,
    requestKey: "q1",
    rows: [createTestBlobRow({ referenceCount: 2 })],
    totalCount: 1,
    type: "settled",
  });
  expect(updated).not.toBe(populated);
  expect(updated.list.rows[0]?.referenceCount).toBe(2);

  // Failed state clears rows and transitions back to loading on start.
  const failed = transitionBlobInfoFetch(updated, {
    error: "disk error",
    offset: 0,
    type: "failed",
  });
  expect(failed.status).toBe("error");
  expect(failed.list.error).toBe("disk error");
  expect(failed.list.rows).toEqual([]);

  const retrying = transitionBlobInfoFetch(failed, {
    requestKey: "q1",
    type: "start",
  });
  expect(retrying.status).toBe("loading");
  expect(retrying.list.isLoading).toBe(true);
  expect(retrying.list.error).toBeNull();
});
