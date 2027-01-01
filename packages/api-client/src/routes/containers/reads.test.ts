import { expect, test } from "bun:test";
import { containerDocumentLanes, containerParentLanes } from "./reads";

const emptyPage = {
  hasMore: false,
  items: [],
  nextWatermark: null,
  tombstones: [],
};

test("container read client metadata derives from shared operations", () => {
  expect(containerDocumentLanes.method).toBe("POST");
  expect(containerDocumentLanes.path).toBe("/containers/documents/query");

  expect(containerParentLanes.method).toBe("POST");
  expect(containerParentLanes.path).toBe("/containers/parent-lanes/query");
});

test("parent-lane responses retain their request-bound lane guard", () => {
  const request = {
    lanes: [{ laneId: "root", parentId: null, watermark: null }],
  };

  expect(
    containerParentLanes.isResponseForRequest(request, {
      results: [{ laneId: "root", page: emptyPage }],
    }),
  ).toBe(true);
  expect(
    containerParentLanes.isResponseForRequest(request, {
      results: [{ laneId: "unexpected", page: emptyPage }],
    }),
  ).toBe(false);
});
