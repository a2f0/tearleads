import { expect, test } from "bun:test";
import type { ListContainerDocumentLanesRequest } from "@tearleads/validators/request";
import type { SyncWatermark } from "@tearleads/validators/response";
import {
  listAllContainerDocumentHeadLanes,
  listContainerDocumentHeadLanesFromApi,
  listContainerDocumentLanesFromApi,
} from "./containerDocumentListing";
import type {
  ContainerDocumentDiscoveryApi,
  ListContainerDocumentsResponse,
  ListedContainerDocument,
  ListedContainerDocumentHead,
} from "./documentDiscoveryTypes";

type LaneApi = Pick<
  ContainerDocumentDiscoveryApi,
  "listContainerDocumentLanes"
>;

function head(id: string, updateCount = 0): ListedContainerDocumentHead {
  return {
    currentAccessEpoch: 1,
    currentAccessStateHash: `hash-${id}`,
    id,
    updateCount,
  };
}

function summary(id: string): ListedContainerDocument {
  return {
    ...head(id),
    createdAt: "2026-07-30T12:00:00.000Z",
    linkedContainerIds: ["container-a"],
    referencedPrincipals: [],
    updatedAt: "2026-07-30T12:00:00.000Z",
  };
}

function headsPage(
  heads: ReadonlyArray<ListedContainerDocumentHead>,
  next: SyncWatermark | null = null,
): ListContainerDocumentsResponse {
  return {
    hasMore: next !== null,
    heads: [...heads],
    items: [],
    nextWatermark: next,
    tombstones: [],
  };
}

const cursor = (id: string): SyncWatermark => ({
  id: `d1/${id}`,
  updatedAt: "2026-07-30T12:00:00.000Z",
});

/** An API that answers each lane from `answer`, recording what it was asked. */
function laneApi(
  answer: (
    lane: ListContainerDocumentLanesRequest["lanes"][number],
  ) => ListContainerDocumentsResponse | null,
) {
  const requests: Array<{
    readonly input: ListContainerDocumentLanesRequest;
    readonly options: unknown;
  }> = [];
  const api: LaneApi = {
    listContainerDocumentLanes: async (input, options) => {
      requests.push({ input, options });
      return {
        results: input.lanes.map((lane) => {
          const page = answer(lane);
          return page
            ? { laneId: lane.laneId, page }
            : { failure: { code: undefined }, laneId: lane.laneId };
        }),
      };
    },
  };
  return { api, requests };
}

function listHeads(api: LaneApi, containerIds: ReadonlyArray<string>) {
  return listAllContainerDocumentHeadLanes({
    containerIds,
    listContainerDocumentHeadLanes: (lanes) =>
      listContainerDocumentHeadLanesFromApi(api, lanes),
  });
}

test("a heads listing asks every lane for heads from no watermark and pages them", async () => {
  const { api, requests } = laneApi(({ containerId, watermark }) => {
    if (containerId === "refused") return null;
    if (containerId === "complete") return headsPage([head("c", 3)]);
    return watermark
      ? headsPage([head("p2")])
      : headsPage([head("p1")], cursor("p2"));
  });

  const listed = await listHeads(api, ["complete", "paged", "refused"]);

  // One request lists every first page; only the paged lane continues.
  expect(
    requests.map(({ input }) =>
      input.lanes.map(({ containerId, headsOnly, laneId, watermark }) => [
        containerId,
        headsOnly,
        laneId,
        watermark?.id ?? null,
      ]),
    ),
  ).toEqual([
    [
      ["complete", true, "j-0", null],
      ["paged", true, "j-1", null],
      ["refused", true, "j-2", null],
    ],
    [["paged", true, "j-0", "d1/p2"]],
  ]);
  // It settles nothing: no error is reported for it.
  expect(requests.map(({ options }) => options)).toEqual([
    { reportErrors: false },
    { reportErrors: false },
  ]);
  expect(listed.get("complete")).toEqual({
    isFullListing: true,
    items: [head("c", 3)],
    nextWatermark: null,
    tombstones: [],
  });
  expect(listed.get("paged")).toMatchObject({
    isFullListing: true,
    items: [head("p1"), head("p2")],
  });
  expect(listed.get("refused")).toBeNull();
});

test("a heads lane answered in another shape is refused, and the others still list", async () => {
  const { api } = laneApi(({ containerId }) => {
    // Full summaries where heads were asked for.
    if (containerId === "summaries") {
      return {
        hasMore: false,
        items: [summary("s")],
        nextWatermark: null,
        tombstones: [],
      };
    }
    // Heads beside summaries: the page is neither shape.
    if (containerId === "both") {
      return { ...headsPage([head("b")]), items: [summary("b")] };
    }
    return headsPage([head("h")]);
  });

  const listed = await listHeads(api, ["summaries", "both", "heads"]);

  expect(listed.get("summaries")).toBeNull();
  expect(listed.get("both")).toBeNull();
  expect(listed.get("heads")).toMatchObject({ items: [head("h")] });
});

test("a full-row listing refuses a page of heads", async () => {
  const { api, requests } = laneApi(({ containerId }) =>
    containerId === "heads"
      ? headsPage([head("h")])
      : {
          hasMore: false,
          items: [summary("s")],
          nextWatermark: null,
          tombstones: [],
        },
  );

  const pages = await listContainerDocumentLanesFromApi(
    api,
    [
      { containerId: "heads", watermark: null },
      { containerId: "summaries", watermark: null },
    ],
    false,
  );

  expect(pages?.[0]).toBeNull();
  expect(pages?.[1]).toMatchObject({ items: [{ id: "s" }] });
  // A listing that applies rows never asks for heads.
  expect(requests[0]?.input.lanes.map((lane) => "headsOnly" in lane)).toEqual([
    false,
    false,
  ]);
});

test("a head served again unchanged ends its lane as a replay; a moved head does not", async () => {
  const { api } = laneApi(({ containerId, watermark }) => {
    if (!watermark) return headsPage([head("a", 1)], cursor("next"));
    // The second page serves the first page's document again.
    return containerId === "replayed"
      ? headsPage([head("a", 1)])
      : headsPage([head("a", 2)]);
  });

  const listed = await listHeads(api, ["replayed", "moved"]);

  expect(listed.get("replayed")).toBe("unavailable");
  // An update between the pages republished the document: both rows stand.
  expect(listed.get("moved")).toMatchObject({
    items: [head("a", 1), head("a", 2)],
  });
});

test("a failed heads request marks only the lanes it carried unavailable", async () => {
  const containerIds = Array.from(
    { length: 33 },
    (_, index) => `container-${index}`,
  );
  let requests = 0;
  const listed = await listAllContainerDocumentHeadLanes({
    containerIds,
    listContainerDocumentHeadLanes: async (lanes) => {
      requests += 1;
      return requests === 1
        ? null
        : lanes.map(() => ({
            hasMore: false,
            items: [head("d")],
            nextWatermark: null,
            tombstones: [],
          }));
    },
  });

  expect(containerIds.slice(0, 32).map((id) => listed.get(id))).toEqual(
    Array.from({ length: 32 }, () => "unavailable"),
  );
  expect(listed.get("container-32")).toMatchObject({ items: [head("d")] });
});

test("a removal elsewhere in the batch leaves a heads lane as it was served", async () => {
  // A head names no placement, so a tombstone in another lane has none to
  // contradict; a full-row batch discards both lanes here.
  const { api } = laneApi(({ containerId }) =>
    containerId === "container-a"
      ? {
          ...headsPage([]),
          nextWatermark: cursor("later"),
          tombstones: [
            {
              containerId,
              documentId: "document-a",
              updatedAt: "2026-07-30T12:00:00.000Z",
            },
          ],
        }
      : {
          ...headsPage([head("document-a")]),
          nextWatermark: cursor("earlier"),
        },
  );

  const listed = await listHeads(api, ["container-a", "container-b"]);

  expect(listed.get("container-a")).toMatchObject({
    items: [],
    tombstones: [{ documentId: "document-a" }],
  });
  expect(listed.get("container-b")).toMatchObject({
    items: [head("document-a")],
  });
});
