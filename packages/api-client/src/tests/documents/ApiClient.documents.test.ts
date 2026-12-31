import { expect } from "bun:test";
import { documentSyncOperation } from "@tearleads/validators/operation";
import { HttpResponse, http } from "msw";
import {
  createDocumentCreateRequest,
  createDocumentCreateResponse,
  createDocumentLinkSetMutationRequest,
  createDocumentLinkSetMutationResponse,
  createDocumentSyncRequest,
  createDocumentSyncResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  summarizeHttpCalls,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createErrorTrackingClient,
  createRecordingApiClient,
  runPostConflictResult,
} from "../../../test/helpers/client/httpTestHelpers";
import { ApiClient } from "../../ApiClient";
import { ApiRequestMetrics } from "../../apiRequestMetrics";

function runSyncConflictFailure(body: Record<string, unknown>) {
  return runPostConflictResult("/documents/:documentId/sync", body, (client) =>
    client.syncDocumentResult("document-1", createDocumentSyncRequest(), {
      reportErrors: false,
    }),
  );
}

testApiClient(
  "posts signed document link-set mutations to the route namespace",
  async () => {
    const { calls, client } = createRecordingApiClient(() =>
      HttpResponse.json(createDocumentLinkSetMutationResponse()),
    );
    const mutation = createDocumentLinkSetMutationRequest();

    expect(await client.linkDocument("document-1", mutation)).not.toBeNull();
    expect(await client.unlinkDocument("document-1", mutation)).not.toBeNull();

    expect(summarizeHttpCalls(calls)).toEqual([
      {
        body: JSON.stringify(mutation),
        input: `${apiBaseUrl}/documents/document-1/link`,
        method: "POST",
      },
      {
        body: JSON.stringify(mutation),
        input: `${apiBaseUrl}/documents/document-1/unlink`,
        method: "POST",
      },
    ]);
  },
);

testApiClient(
  "posts signed document create and sync mutations to the route namespace",
  async () => {
    const metrics = new ApiRequestMetrics();
    const documentId = "document /%雪";
    const syncInFlight = () =>
      metrics.isResourceInFlight("alice", documentSyncOperation, documentId);
    const activityAtDispatch: boolean[] = [];
    const { calls } = createRecordingApiClient((request) => {
      activityAtDispatch.push(syncInFlight());
      const body = request.url.endsWith("/sync")
        ? createDocumentSyncResponse()
        : createDocumentCreateResponse();
      return HttpResponse.json(body);
    });

    const client = new ApiClient(apiBaseUrl, {
      metrics,
      getIdentity: () => "alice",
    });
    const createRequest = createDocumentCreateRequest();
    const syncRequest = createDocumentSyncRequest();

    expect(await client.createDocument(createRequest)).not.toBeNull();
    expect(await client.syncDocument(documentId, syncRequest)).not.toBeNull();

    expect(activityAtDispatch).toEqual([false, true]);
    expect(syncInFlight()).toBe(false);

    expect(summarizeHttpCalls(calls)).toEqual([
      {
        body: JSON.stringify(createRequest),
        input: `${apiBaseUrl}/documents`,
        method: "POST",
      },
      {
        body: JSON.stringify(syncRequest),
        input: `${apiBaseUrl}/documents/document%20%2F%25%E9%9B%AA/sync`,
        method: "POST",
      },
    ]);
  },
);

testApiClient("rejects an invalid document sync response shape", async () => {
  server.use(
    http.post(`${apiBaseUrl}/documents/:documentId/sync`, () =>
      HttpResponse.json({
        ...createDocumentSyncResponse(),
        pullPage: undefined,
      }),
    ),
  );

  const { client, errors } = createErrorTrackingClient();

  await expect(
    client.syncDocument("document-1", createDocumentSyncRequest()),
  ).resolves.toBeNull();
  expect(errors).toEqual([
    "Invalid response shape for /documents/document-1/sync",
  ]);
});

testApiClient("rejects malformed coded document sync failures", async () => {
  const result = await runSyncConflictFailure({
    code: "document_sync_state_stale",
    error: "Untrusted stale state",
    principalHeads: [{}],
  });

  expect(result.kind).toBe("http");
  expect(result.status).toBe(409);
  expect(result.code).toBeUndefined();
  expect(result.stalePrincipalHeads).toBeUndefined();
  expect(result.message).toContain("Invalid failure response body");
  expect(result.message.includes("Untrusted stale state")).toBe(false);
});

testApiClient(
  "exposes the refused peers of a peer-owned document sync",
  async () => {
    const peerFrontiers = [{ committedEndCounter: 5, peerId: "900" }];
    const result = await runSyncConflictFailure({
      code: "document_sync_peer_owned",
      error: "Document peer is owned by another device",
      peerFrontiers,
    });

    expect(result.status).toBe(409);
    expect(result.code).toBe("document_sync_peer_owned");
    expect(result.peerFrontiers).toEqual(peerFrontiers);
    expect(result.stalePrincipalHeads).toBeUndefined();
  },
);

testApiClient(
  "rejects malformed peer-owned document sync failures",
  async () => {
    const result = await runSyncConflictFailure({
      code: "document_sync_peer_owned",
      error: "Untrusted peers",
      peerFrontiers: [{ committedEndCounter: -1, peerId: "not-a-peer" }],
    });

    expect(result.code).toBeUndefined();
    expect(result.peerFrontiers).toBeUndefined();
    expect(result.message).toContain("Invalid failure response body");
  },
);
