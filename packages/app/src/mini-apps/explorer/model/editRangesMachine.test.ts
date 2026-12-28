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

test("only the current request can finish", () => {
  const second = run(
    { cursor: null, requestId: 1, type: "request" },
    { cursor: null, requestId: 2, type: "request" },
  );
  const late: EditRangesEvent = {
    page: createPage(["1"]),
    requestId: 1,
    type: "succeed",
  };
  expect(editRangesTransition(second, late)).toBe(second);
  expect(
    editRangesTransition(second, { error: "Late", requestId: 1, type: "fail" }),
  ).toBe(second);

  const reset = run(
    { cursor: null, requestId: 1, type: "request" },
    { type: "reset" },
  );
  expect(editRangesTransition(reset, late)).toBe(reset);
  expect(reset.status).toBe("idle");
});

test("the list is read when shown, unless it is here or on its way", () => {
  const request = { cursor: null, requestId: 1, type: "request" } as const;
  expect(needsEditRanges(INITIAL_EDIT_RANGES_STATE)).toBe(true);
  expect(needsEditRanges(run(request))).toBe(false);
  expect(needsEditRanges(run(...FIRST_PAGE))).toBe(false);
  expect(
    needsEditRanges(run(request, { error: "No", requestId: 1, type: "fail" })),
  ).toBe(true);
});
