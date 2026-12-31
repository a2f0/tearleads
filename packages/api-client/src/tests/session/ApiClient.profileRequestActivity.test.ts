import { expect } from "bun:test";
import {
  documentSyncOperation,
  queryDocumentWriterProjectionsOperation,
  updateOrganizationProfileOperation,
} from "@tearleads/validators/operation";
import { http } from "msw";
import {
  createDocumentSyncRequest,
  createDocumentSyncResponse,
  createDocumentWriterProjectionResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { encodeSingleDocumentProjectionBatch } from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";
import { ApiRequestMetrics } from "../../apiRequestMetrics";
import {
  resourceRequestActivity,
  withResourceRequestActivity,
} from "../../resourceRequestActivity";

const projection = createDocumentWriterProjectionResponse();
const organizationId = "11111111-1111-4111-8111-111111111111";
for (const target of [
  {
    operation: documentSyncOperation,
    resourceId: projection.documentId,
    response: createDocumentSyncResponse(),
    request: (client: ApiClient) =>
      client.syncDocument(projection.documentId, createDocumentSyncRequest()),
  },
  {
    operation: queryDocumentWriterProjectionsOperation,
    resourceId: projection.documentId,
    response: encodeSingleDocumentProjectionBatch(projection),
    request: (client: ApiClient) =>
      client.getDocumentWriterProjection(projection.documentId),
  },
  {
    operation: updateOrganizationProfileOperation,
    resourceId: organizationId,
    response: { organizationId, profileDocumentId: null },
    request: (client: ApiClient) =>
      client.updateOrganizationProfile(organizationId, {
        profileDocumentId: null,
      }),
  },
]) {
  testApiClient(
    `${target.operation.id} stays active until its response body arrives`,
    async () => {
      const metrics = new ApiRequestMetrics();
      const client = new ApiClient(apiBaseUrl, {
        metrics,
        getIdentity: () => "alice",
      });
      const active = () =>
        metrics.isResourceInFlight(
          "alice",
          target.operation,
          target.resourceId,
        );
      const headers = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      client.setOnNetworkSuccess(headers.resolve);
      let activeAtDispatch = false;
      server.use(
        http.all(`${apiBaseUrl}/*`, () => {
          activeAtDispatch = active();
          return new Response(
            new ReadableStream({
              async start(controller) {
                await release.promise;
                controller.enqueue(
                  new TextEncoder().encode(JSON.stringify(target.response)),
                );
                controller.close();
              },
            }),
            { headers: { "Content-Type": "application/json" } },
          );
        }),
      );
      const result = target.request(client);
      try {
        await headers.promise;
        expect(activeAtDispatch).toBe(true);
        expect(metrics.getSnapshot("alice").inFlight).toBe(0);
        expect(active()).toBe(true);
      } finally {
        release.resolve();
        await result;
      }
      expect(await result).not.toBeNull();
      expect(active()).toBe(false);
    },
  );
}

testApiClient(
  "aborting a document sync after headers releases its activity",
  async () => {
    const metrics = new ApiRequestMetrics();
    const client = new ApiClient(apiBaseUrl, {
      metrics,
      getIdentity: () => "alice",
    });
    const controller = new AbortController();
    const headers = Promise.withResolvers<void>();
    client.setOnNetworkSuccess(headers.resolve);
    server.use(
      http.post(
        `${apiBaseUrl}/documents/:id/sync`,
        ({ request }) =>
          new Response(
            new ReadableStream({
              start(body) {
                body.enqueue(new TextEncoder().encode("{"));
                request.signal.addEventListener(
                  "abort",
                  () => body.error(request.signal.reason),
                  { once: true },
                );
              },
            }),
            { headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const result = client.syncDocumentResult(
      projection.documentId,
      createDocumentSyncRequest(),
      { signal: controller.signal },
    );
    const active = () =>
      metrics.isResourceInFlight(
        "alice",
        documentSyncOperation,
        projection.documentId,
      );
    try {
      await headers.promise;
      expect(active()).toBe(true);
    } finally {
      controller.abort();
    }
    expect(await result).toMatchObject({ ok: false, kind: "cancelled" });
    expect(active()).toBe(false);
  },
);

testApiClient(
  "multi-id resource activity tracks all ids and unwinds partial releases if beginResource throws",
  async () => {
    const metrics = new ApiRequestMetrics();
    const ids = ["doc-a", "doc-b", "doc-c"] as const;
    await withResourceRequestActivity(ids, {}, async (options) => {
      options[resourceRequestActivity].start(
        metrics,
        "alice",
        queryDocumentWriterProjectionsOperation,
      );
      for (const id of ids) {
        expect(
          metrics.isResourceInFlight(
            "alice",
            queryDocumentWriterProjectionsOperation,
            id,
          ),
        ).toBe(true);
      }
    });
    for (const id of ids) {
      expect(
        metrics.isResourceInFlight(
          "alice",
          queryDocumentWriterProjectionsOperation,
          id,
        ),
      ).toBe(false);
    }

    const originalBegin = metrics.beginResource.bind(metrics);
    let calls = 0;
    const throwingMetrics = Object.assign(new ApiRequestMetrics(), {
      beginResource(
        identity: string | null,
        operation: typeof queryDocumentWriterProjectionsOperation,
        resourceId: string,
      ) {
        calls += 1;
        if (calls === 2) throw new Error("metrics failure");
        return originalBegin(identity, operation, resourceId);
      },
    });
    await expect(
      withResourceRequestActivity(["doc-1", "doc-2"], {}, async (options) => {
        options[resourceRequestActivity].start(
          throwingMetrics,
          "alice",
          queryDocumentWriterProjectionsOperation,
        );
      }),
    ).rejects.toThrow("metrics failure");
    expect(
      metrics.isResourceInFlight(
        "alice",
        queryDocumentWriterProjectionsOperation,
        "doc-1",
      ),
    ).toBe(false);
  },
);
