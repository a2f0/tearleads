import { expect, test } from "bun:test";
import type { DocumentAttributionRangesPage } from "@tearleads/client-sdk";
import {
  compactAttributionSegment,
  createAttributionRangesPage,
} from "../detail/document/ExplorerDocumentInfoSections.testFixtures";
import {
  type EditRangesEvent,
  type EditRangesState,
  editRangesTransition,
  getEditRangeItems,
  INITIAL_EDIT_RANGES_STATE,
  needsEditRanges,
} from "./editRangesMachine";

function createPage(
  peerIds: ReadonlyArray<string>,
  nextCursor: string | null = null,
): DocumentAttributionRangesPage {
  return createAttributionRangesPage(
    peerIds.map((peerId) => ({
      ...compactAttributionSegment,
      peerId,
      updateId: `update-${peerId}`,
    })),
    { nextCursor },
  );
}

function run(...events: ReadonlyArray<EditRangesEvent>): EditRangesState {
  return events.reduce(editRangesTransition, INITIAL_EDIT_RANGES_STATE);
}

const peers = (state: EditRangesState) =>
  getEditRangeItems(state).map((item) => item.peerId);

const FIRST_PAGE: ReadonlyArray<EditRangesEvent> = [
  { cursor: null, requestId: 1, type: "request" },
  { page: createPage(["1"], "next"), requestId: 1, type: "succeed" },
];

test("a later page adds to the list, and one from the start replaces it", () => {
  const next = run(
    ...FIRST_PAGE,
    { cursor: "next", requestId: 2, type: "request" },
    { page: createPage(["2"]), requestId: 2, type: "succeed" },
  );
  expect(next.status).toBe("loaded");
  expect(peers(next)).toEqual(["1", "2"]);

  const reread = [
    { cursor: null, requestId: 3, type: "request" },
    { page: createPage(["3"]), requestId: 3, type: "succeed" },
  ] satisfies EditRangesEvent[];
  expect(peers(reread.reduce(editRangesTransition, next))).toEqual(["3"]);
});

test("the pages read so far stay while the next loads and after it fails", () => {
  const loading = run(...FIRST_PAGE, {
    cursor: "next",
    requestId: 2,
    type: "request",
  });
  expect(loading.status).toBe("loading");
  expect(peers(loading)).toEqual(["1"]);
  const failed = editRangesTransition(loading, {
    error: "Offline",
    requestId: 2,
    type: "fail",
  });
  expect(failed).toMatchObject({ error: "Offline", status: "failed" });
  expect(peers(failed)).toEqual(["1"]);
});

const REQUEST_1: EditRangesEvent = {
  cursor: null,
  requestId: 1,
  type: "request",
};
const REQUEST_2: EditRangesEvent = { ...REQUEST_1, requestId: 2 };
const SUCCEED_1: EditRangesEvent = {
  page: createPage(["1"]),
  requestId: 1,
  type: "succeed",
};
const FAIL_1: EditRangesEvent = { error: "No", requestId: 1, type: "fail" };
const RESET: EditRangesEvent = { type: "reset" };

test.each<[string, ReadonlyArray<EditRangesEvent>]>([
  ["idle", []],
  ["loading another request", [REQUEST_1, REQUEST_2]],
  ["loading after a reset", [REQUEST_1, RESET, REQUEST_2]],
  ["reset while loading", [REQUEST_1, RESET]],
  ["loaded", [REQUEST_1, SUCCEED_1]],
  ["failed", [REQUEST_1, FAIL_1]],
])("a request that is not current changes nothing when %s", (_name, events) => {
  const state = run(...events);
  expect(editRangesTransition(state, SUCCEED_1)).toBe(state);
  expect(editRangesTransition(state, FAIL_1)).toBe(state);
});

test.each<[string, ReadonlyArray<EditRangesEvent>]>([
  ["loading", [REQUEST_1]],
  ["loaded", [REQUEST_1, SUCCEED_1]],
  ["failed", [REQUEST_1, FAIL_1]],
])("from %s, the list can be read again or dropped", (_name, events) => {
  const state = run(...events);
  expect(editRangesTransition(state, REQUEST_2)).toMatchObject({
    requestId: 2,
    status: "loading",
  });
  expect(editRangesTransition(state, RESET)).toBe(INITIAL_EDIT_RANGES_STATE);
});

test("the list is read when shown, unless it is here or on its way", () => {
  expect(needsEditRanges(INITIAL_EDIT_RANGES_STATE)).toBe(true);
  expect(needsEditRanges(run(REQUEST_1))).toBe(false);
  expect(needsEditRanges(run(...FIRST_PAGE))).toBe(false);
  expect(needsEditRanges(run(REQUEST_1, FAIL_1))).toBe(true);
});
