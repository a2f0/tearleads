import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  recordedRoute,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { createErrorTrackingClient } from "../../../test/helpers/client/httpTestHelpers";
import {
  emptyLanePage,
  expectInvalidParentLaneBatch,
} from "../../../test/helpers/client/laneAndProjectionTestHelpers";

testApiClient(
  "distinguishes idsOnly parent-lane requests and rejects mismatched result shapes",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const expectedIdsResult = {
      results: [
        {
          idsPage: {
            hasMore: false,
            items: [
              {
                effectiveAccessLevel: "admin" as const,
                id: "container-1",
                organizationId: "org-1",
                parentId: null,
              },
            ],
            nextWatermark: null,
          },
          laneId: "root",
        },
      ],
    };
    server.use(
      recordedRoute("post", "/containers/parent-lanes/query", calls, () =>
        HttpResponse.json(expectedIdsResult),
      ),
    );

    const { client, errors } = createErrorTrackingClient();

    const idsResult = await client.listContainerParentLanes({
      lanes: [
        { idsOnly: true, laneId: "root", parentId: null, watermark: null },
      ],
    });
    expect(idsResult).toEqual(expectedIdsResult);
    // Returning an idsPage for a non-idsOnly request is rejected as malformed.
    await expectInvalidParentLaneBatch(client, errors, [
      { laneId: "root", parentId: null, watermark: null },
    ]);
    expect(calls).toHaveLength(2);
  },
);

testApiClient(
  "reports per-lane non-absence parent-lane failures while returning the batch",
  async () => {
    server.use(
      http.post(`${apiBaseUrl}/containers/parent-lanes/query`, () =>
        HttpResponse.json({
          results: [
            { laneId: "healthy", page: emptyLanePage() },
            {
              failure: {
                error: "Container manifest bundle missing",
                status: 409,
              },
              laneId: "broken",
            },
          ],
        }),
      ),
    );
    const { client, errors } = createErrorTrackingClient();

    const result = await client.listContainerParentLanes({
      lanes: [
        { laneId: "healthy", parentId: null, watermark: null },
        {
          laneId: "broken",
          parentId: "11111111-1111-4111-8111-111111111111",
          watermark: null,
        },
      ],
    });
    expect(result?.results).toHaveLength(2);
    expect(errors).toEqual([
      "POST /containers/parent-lanes/query: 409 Container manifest bundle missing",
    ]);
  },
);
