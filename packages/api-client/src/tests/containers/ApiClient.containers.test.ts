import { expect } from "bun:test";
import type { ListContainerParentLanesRequest } from "@tearleads/validators/request";
import type { ListContainerParentLanesResponse } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createContainerCreateWithMetadataDocumentRequest,
  createContainerCreateWithMetadataDocumentResponse,
  createContainerMutationRequest,
  createContainerMutationResponse,
  createPrincipalPolicyBundleResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  recordedRoute,
  server,
  summarizeHttpCalls,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createErrorTrackingClient,
  createRecordingApiClient,
  runPostConflictResult,
} from "../../../test/helpers/client/httpTestHelpers";
import {
  emptyLanePage,
  expectInvalidParentLaneBatch,
  stubDeferredPost,
} from "../../../test/helpers/client/laneAndProjectionTestHelpers";
import { ApiClient } from "../../ApiClient";

function runContainerCreateConflict(body: Record<string, unknown>) {
  return runPostConflictResult(
    "/containers/with-metadata-document",
    body,
    (client) =>
      client.createContainerWithMetadataDocumentResult(
        createContainerCreateWithMetadataDocumentRequest(),
        { reportErrors: false },
      ),
  );
}

testApiClient(
  "posts signed container mutations to the route namespace",
  async () => {
    const { calls, client } = createRecordingApiClient(() =>
      HttpResponse.json(createContainerMutationResponse()),
    );
    const mutation = createContainerMutationRequest();

    for (const run of [
      () => client.shareContainer("container-1", mutation),
      () => client.revokeContainer("container-1", mutation),
      () => client.rekeyContainer("container-1", mutation),
      () => client.moveContainer("container-1", mutation),
    ]) {
      expect(await run()).not.toBeNull();
    }

    expect(
      calls.map((call) => ({
        body: call.body,
        contentType: call.contentType,
        input: call.url,
        method: call.method,
      })),
    ).toEqual(
      ["share", "revoke", "rekey", "move"].map((action) => ({
        body: JSON.stringify(mutation),
        contentType: "application/json",
        input: `${apiBaseUrl}/containers/container-1/${action}`,
        method: "POST",
      })),
    );
  },
);

testApiClient(
  "posts composite container metadata creates to the route namespace",
  async () => {
    const request = createContainerCreateWithMetadataDocumentRequest();
    const { calls, client } = createRecordingApiClient(() =>
      HttpResponse.json(createContainerCreateWithMetadataDocumentResponse()),
    );

    expect(
      await client.createContainerWithMetadataDocument(request),
    ).not.toBeNull();

    expect(summarizeHttpCalls(calls)).toEqual([
      {
        body: JSON.stringify(request),
        input: `${apiBaseUrl}/containers/with-metadata-document`,
        method: "POST",
      },
    ]);
  },
);

testApiClient(
  "returns stale principal policy heads from container create failures",
  async () => {
    const {
      principalType,
      principalId,
      version,
      stateHash,
      keyEpoch,
      keyFingerprint,
    } = createPrincipalPolicyBundleResponse().currentState;
    const principalHead = {
      principalType,
      principalId,
      version,
      stateHash,
      keyEpoch,
      keyFingerprint,
    };
    const result = await runContainerCreateConflict({
      code: "principal_policy_stale",
      error: "Principal policy is stale",
      principalHeads: [principalHead],
    });

    expect(result.stalePrincipalHeads).toEqual([principalHead]);
  },
);

testApiClient(
  "flags container creates refused for a taken system slot",
  async () => {
    const result = await runContainerCreateConflict({
      error: "Container system slot is already taken",
      systemSlotTaken: true,
    });

    expect(result.code).toBeUndefined();
    expect(result.systemSlotTaken).toBe(true);
  },
);

function createParentLaneBatchRequest(): ListContainerParentLanesRequest {
  return {
    lanes: [
      {
        laneId: "root",
        limit: 50,
        parentId: null,
        watermark: null,
      },
      {
        laneId: "child",
        parentId: "11111111-1111-4111-8111-111111111111",
        watermark: {
          id: "container-watermark",
          updatedAt: "2026-07-18T12:00:00.000Z",
        },
      },
    ],
  };
}

testApiClient("posts an exact parent-lane batch request", async () => {
  const calls: CapturedHttpCall[] = [];
  const request = createParentLaneBatchRequest();
  const response = {
    results: request.lanes.toReversed().map((lane) => ({
      laneId: lane.laneId,
      page: emptyLanePage(),
    })),
  } satisfies ListContainerParentLanesResponse;
  server.use(
    recordedRoute("post", "/containers/parent-lanes/query", calls, () =>
      HttpResponse.json(response),
    ),
  );

  const client = new ApiClient(apiBaseUrl);

  await expect(client.listContainerParentLanes(request)).resolves.toEqual(
    response,
  );
  expect(calls).toEqual([
    {
      authorization: null,
      body: JSON.stringify(request),
      contentType: "application/json",
      method: "POST",
      url: `${apiBaseUrl}/containers/parent-lanes/query`,
    },
  ]);
});

testApiClient(
  "coalesces identical in-flight parent-lane batches without caching settled responses",
  async () => {
    const request = createParentLaneBatchRequest();
    const response = {
      results: request.lanes.map((lane) => ({
        laneId: lane.laneId,
        page: emptyLanePage(),
      })),
    };
    const stub = stubDeferredPost("/containers/parent-lanes/query", () =>
      HttpResponse.json(response),
    );

    const client = new ApiClient(apiBaseUrl);
    const firstRequest = client.listContainerParentLanes(request);
    await stub.started;
    const secondRequest = client.listContainerParentLanes(request);
    stub.finish();

    await expect(Promise.all([firstRequest, secondRequest])).resolves.toEqual([
      response,
      response,
    ]);
    await expect(client.listContainerParentLanes(request)).resolves.toEqual(
      response,
    );
    expect(stub.calls.map((call) => call.body)).toEqual([
      JSON.stringify(request),
      JSON.stringify(request),
    ]);
  },
);

testApiClient("rejects a malformed parent-lane batch response", async () => {
  server.use(
    http.post(`${apiBaseUrl}/containers/parent-lanes/query`, () =>
      HttpResponse.json({
        results: [{ laneId: "root", page: null }],
      }),
    ),
  );

  const { client, errors } = createErrorTrackingClient();
  await expectInvalidParentLaneBatch(client, errors, [
    { laneId: "root", parentId: null, watermark: null },
  ]);
});

testApiClient("rejects missing or unexpected parent-lane results", async () => {
  server.use(
    http.post(`${apiBaseUrl}/containers/parent-lanes/query`, () =>
      HttpResponse.json({
        results: [
          { laneId: "root", page: emptyLanePage() },
          { laneId: "unexpected", page: emptyLanePage() },
        ],
      }),
    ),
  );

  const { client, errors } = createErrorTrackingClient();
  await expectInvalidParentLaneBatch(client, errors, [
    { laneId: "root", parentId: null, watermark: null },
    {
      laneId: "child",
      parentId: "11111111-1111-4111-8111-111111111111",
      watermark: null,
    },
  ]);
});
