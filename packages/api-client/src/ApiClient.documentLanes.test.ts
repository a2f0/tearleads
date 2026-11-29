import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { ApiClient } from "./ApiClient";

const DOCUMENT_LANE_CONTAINER_ID = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff";
const documentLaneRequest = {
  lanes: [
    {
      containerId: DOCUMENT_LANE_CONTAINER_ID,
      laneId: "lane-0",
      watermark: null,
    },
  ],
};

testApiClient(
  "coalesces in-flight container document lanes without caching settled responses",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const firstDocumentsRequestStarted = createDeferred<void>();
    const finishDocumentsRequest = createDeferred<void>();
    const listContainerDocumentLanesResponse = {
      results: [
        {
          laneId: "lane-0",
          page: {
            hasMore: false,
            items: [],
            nextWatermark: null,
            tombstones: [],
          },
        },
      ],
    };

    server.use(
      http.post(
        `${apiBaseUrl}/containers/documents/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          if (calls.length === 1) {
            firstDocumentsRequestStarted.resolve();
            await finishDocumentsRequest.promise;
          }
          return HttpResponse.json(listContainerDocumentLanesResponse);
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const firstDocumentsRequest =
      client.listContainerDocumentLanes(documentLaneRequest);
    await firstDocumentsRequestStarted.promise;
    const secondDocumentsRequest =
      client.listContainerDocumentLanes(documentLaneRequest);
    const stricter = client.listContainerDocumentLanes({
      ...documentLaneRequest,
      afterParentPage: {
        parentId: null,
        watermark: {
          id: "newer-checkpoint",
          updatedAt: "2026-02-01T00:00:00Z",
        },
      },
    });
    const older = client.listContainerDocumentLanes({
      ...documentLaneRequest,
      afterParentPage: {
        parentId: null,
        watermark: {
          id: "older-checkpoint",
          updatedAt: "2026-02-01T00:00:00Z",
        },
      },
    });
    finishDocumentsRequest.resolve();
    await Promise.all([stricter, older]);
    await expect(
      Promise.all([firstDocumentsRequest, secondDocumentsRequest]),
    ).resolves.toEqual([
      listContainerDocumentLanesResponse,
      listContainerDocumentLanesResponse,
    ]);

    await expect(
      client.listContainerDocumentLanes(documentLaneRequest),
    ).resolves.toEqual(listContainerDocumentLanesResponse);

    expect(calls.map((call) => call.method)).toEqual([
      "POST",
      "POST",
      "POST",
      "POST",
    ]);
  },
);

testApiClient(
  "reports rejected document lanes except positive absence proofs",
  async () => {
    const errors: string[] = [];
    server.use(
      http.post(`${apiBaseUrl}/containers/documents/query`, () =>
        HttpResponse.json({
          results: [
            {
              failure: { error: "Forbidden", status: 403 },
              laneId: "foreign",
            },
            {
              failure: {
                code: "container_not_found",
                error: "Container not found",
                status: 404,
              },
              laneId: "missing",
            },
            // The absence code proves absence only together with a 404.
            {
              failure: {
                code: "container_not_found",
                error: "Container manifest conflict",
                status: 409,
              },
              laneId: "miscoded-conflict",
            },
            {
              failure: {
                code: "container_not_found",
                error: "Forbidden",
                status: 403,
              },
              laneId: "miscoded-forbidden",
            },
          ],
        }),
      ),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setOnError((message) => errors.push(message));
    const request = {
      lanes: [
        "foreign",
        "missing",
        "miscoded-conflict",
        "miscoded-forbidden",
      ].map((laneId) => ({
        containerId: DOCUMENT_LANE_CONTAINER_ID,
        laneId,
        watermark: null,
      })),
    };

    await expect(
      client.listContainerDocumentLanes(request, { reportErrors: false }),
    ).resolves.not.toBeNull();
    expect(errors).toEqual([]);
    await expect(
      client.listContainerDocumentLanes(request),
    ).resolves.not.toBeNull();
    expect(errors).toEqual([
      "POST /containers/documents/query: 403 Forbidden",
      "POST /containers/documents/query: 409 Container manifest conflict",
      "POST /containers/documents/query: 403 Forbidden",
    ]);
  },
);

testApiClient(
  "rejects document-lane responses that do not answer the requested lanes",
  async () => {
    server.use(
      http.post(`${apiBaseUrl}/containers/documents/query`, () =>
        HttpResponse.json({
          results: [
            {
              laneId: "unexpected",
              page: {
                hasMore: false,
                items: [],
                nextWatermark: null,
                tombstones: [],
              },
            },
          ],
        }),
      ),
    );
    const client = new ApiClient(apiBaseUrl);

    await expect(
      client.listContainerDocumentLanes(documentLaneRequest, {
        reportErrors: false,
      }),
    ).resolves.toBeNull();
  },
);

const emptyPage = {
  hasMore: false,
  items: [],
  nextWatermark: null,
  tombstones: [],
};
const emptyHeadsPage = { ...emptyPage, heads: [] };
const headsOnlyLaneRequest = {
  lanes: documentLaneRequest.lanes.map((lane) => ({
    ...lane,
    headsOnly: true as const,
  })),
};

function asksForHeads(call: CapturedHttpCall): boolean {
  return call.body?.includes('"headsOnly":true') === true;
}

testApiClient(
  "a heads-only listing joins only an identical heads-only listing",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const fullStarted = createDeferred<void>();
    const headsStarted = createDeferred<void>();
    const finish = createDeferred<void>();
    server.use(
      http.post(
        `${apiBaseUrl}/containers/documents/query`,
        async ({ request }) => {
          const call = await captureHttpCall(request);
          calls.push(call);
          const headsOnly = asksForHeads(call);
          (headsOnly ? headsStarted : fullStarted).resolve();
          await finish.promise;
          return HttpResponse.json({
            results: [
              {
                laneId: "lane-0",
                page: headsOnly ? emptyHeadsPage : emptyPage,
              },
            ],
          });
        },
      ),
    );
    const client = new ApiClient(apiBaseUrl);

    // The same lanes, lane ids, limits and watermarks, in both shapes.
    const full = client.listContainerDocumentLanes(documentLaneRequest);
    await fullStarted.promise;
    const heads = client.listContainerDocumentLanes(headsOnlyLaneRequest);
    await headsStarted.promise;
    const joinedHeads = client.listContainerDocumentLanes(headsOnlyLaneRequest);
    const joinedFull = client.listContainerDocumentLanes(documentLaneRequest);
    finish.resolve();

    // Each caller is answered in the shape it asked for.
    const headsResponse = {
      results: [{ laneId: "lane-0", page: emptyHeadsPage }],
    };
    const fullResponse = { results: [{ laneId: "lane-0", page: emptyPage }] };
    await expect(Promise.all([heads, joinedHeads])).resolves.toEqual([
      headsResponse,
      headsResponse,
    ]);
    await expect(Promise.all([full, joinedFull])).resolves.toEqual([
      fullResponse,
      fullResponse,
    ]);
    expect(calls).toHaveLength(2);
  },
);

testApiClient(
  "rejects a document-lane page in the shape the lane did not ask for",
  async () => {
    const errors: string[] = [];
    server.use(
      http.post(
        `${apiBaseUrl}/containers/documents/query`,
        async ({ request }) => {
          const call = await captureHttpCall(request);
          // Answers each shape with the other one.
          return HttpResponse.json({
            results: [
              {
                laneId: "lane-0",
                page: asksForHeads(call) ? emptyPage : emptyHeadsPage,
              },
            ],
          });
        },
      ),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setOnError((message) => errors.push(message));

    // The listing fails like any unusable response: null, never a throw and
    // never a page its caller cannot read.
    for (const request of [headsOnlyLaneRequest, documentLaneRequest]) {
      await expect(
        client.listContainerDocumentLanes(request, { reportErrors: false }),
      ).resolves.toBeNull();
    }
    expect(errors).toEqual([]);
  },
);

testApiClient(
  "rejects a heads-only page that also carries summaries",
  async () => {
    server.use(
      http.post(`${apiBaseUrl}/containers/documents/query`, () =>
        HttpResponse.json({
          results: [
            {
              laneId: "lane-0",
              page: {
                ...emptyHeadsPage,
                items: [
                  {
                    createdAt: "2026-02-01T00:00:00.000Z",
                    currentAccessEpoch: 1,
                    currentAccessStateHash: "head",
                    effectiveAccessLevel: "read",
                    id: "document-1",
                    linkedContainerIds: [],
                    referencedPrincipals: [],
                    updateCount: 0,
                    updatedAt: "2026-02-01T00:00:00.000Z",
                  },
                ],
              },
            },
          ],
        }),
      ),
    );
    const client = new ApiClient(apiBaseUrl);

    await expect(
      client.listContainerDocumentLanes(headsOnlyLaneRequest, {
        reportErrors: false,
      }),
    ).resolves.toBeNull();
    // The same page answers a full-row lane no better: it carries heads.
    await expect(
      client.listContainerDocumentLanes(documentLaneRequest, {
        reportErrors: false,
      }),
    ).resolves.toBeNull();
  },
);

testApiClient(
  "one lane in the wrong shape refuses every lane of its response",
  async () => {
    const lanes = ["right", "wrong"].map((laneId) => ({
      containerId: DOCUMENT_LANE_CONTAINER_ID,
      headsOnly: true as const,
      laneId,
      watermark: null,
    }));
    server.use(
      http.post(`${apiBaseUrl}/containers/documents/query`, () =>
        HttpResponse.json({
          results: [
            { laneId: "right", page: emptyHeadsPage },
            // Full rows' page where heads were asked for.
            { laneId: "wrong", page: emptyPage },
          ],
        }),
      ),
    );
    const client = new ApiClient(apiBaseUrl);

    // The listing fails as a whole: the lane answered correctly is not
    // served on its own, and its caller lists every lane again.
    await expect(
      client.listContainerDocumentLanes({ lanes }, { reportErrors: false }),
    ).resolves.toBeNull();
  },
);
