import { expect } from "bun:test";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  expectRejectedContainerProjection,
  expectRejectedDocumentProjection,
} from "../../../test/helpers/client/laneAndProjectionTestHelpers";
import {
  encodeSingleContainerProjectionBatch,
  encodeSingleDocumentProjectionBatch,
} from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";

function relabelDocumentProjection(
  projection: DocumentWriterProjectionResponse,
  documentId: string,
): DocumentWriterProjectionResponse {
  return {
    ...projection,
    contentKeyBundle: { ...projection.contentKeyBundle, documentId },
    documentId,
    documentKekTargets: { ...projection.documentKekTargets, documentId },
  };
}

// A compromised server answering `POST /containers/writer-projections/query` for
// P with the genuine projection of another container M would otherwise make the
// caller wrap a new child's KEK under M's KEK. The projection must describe
// the object it was requested for.

testApiClient(
  "container writer projection for another container is an invalid response",
  async () => {
    const substituted = createContainerWriterProjectionResponse();
    const requestedContainerId = `${substituted.containerId}-requested`;
    const reported: string[] = [];
    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () =>
        HttpResponse.json(encodeSingleContainerProjectionBatch(substituted)),
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    client.setOnError((message) => {
      reported.push(message);
    });

    expect(
      await client.getContainerWriterProjection(requestedContainerId),
    ).toBeNull();
    expect(
      await client.getContainerWriterProjectionResult(requestedContainerId, {
        reportErrors: false,
      }),
    ).toMatchObject({ kind: "shape", ok: false, status: 200 });
    expect(reported).toHaveLength(1);

    expect(
      await client.getContainerWriterProjection(substituted.containerId),
    ).toEqual(substituted);
  },
);

// Relabeling the mutable top-level id is not enough either: the signed leaf
// manifest and its KEK still describe the substituted container.
testApiClient(
  "container writer projection relabeled with the requested id is invalid",
  async () => {
    const substituted = createContainerWriterProjectionResponse();
    const requestedContainerId = `${substituted.containerId}-requested`;
    await expectRejectedContainerProjection(
      { ...substituted, containerId: requestedContainerId },
      requestedContainerId,
    );
  },
);

testApiClient(
  "document writer projection relabeled with the requested id is invalid",
  async () => {
    const substituted = createDocumentWriterProjectionResponse();
    const requestedDocumentId = `${substituted.documentId}-requested`;
    await expectRejectedDocumentProjection(
      relabelDocumentProjection(substituted, requestedDocumentId),
      requestedDocumentId,
    );
  },
);

testApiClient(
  "document writer projection with a relabeled authorizing path is invalid",
  async () => {
    const projection = createDocumentWriterProjectionResponse();
    const [authorizingPath] = projection.authorizingContainerPaths;
    if (!authorizingPath) {
      throw new Error("Expected an authorizing container path");
    }
    await expectRejectedDocumentProjection(
      {
        ...projection,
        authorizingContainerPaths: [
          { ...authorizingPath, containerId: "relabeled-container" },
        ],
      },
      projection.documentId,
    );
  },
);

testApiClient(
  "document writer projection for another document is an invalid response",
  async () => {
    const substituted = createDocumentWriterProjectionResponse();
    const requestedDocumentId = `${substituted.documentId}-requested`;
    server.use(
      http.post(`${apiBaseUrl}/documents/writer-projections/query`, () =>
        HttpResponse.json(encodeSingleDocumentProjectionBatch(substituted)),
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    expect(
      await client.getDocumentWriterProjection(requestedDocumentId),
    ).toBeNull();
    expect(
      await client.getDocumentWriterProjectionResult(requestedDocumentId, {
        reportErrors: false,
      }),
    ).toMatchObject({ kind: "shape", ok: false, status: 200 });
    expect(
      await client.getDocumentWriterProjection(substituted.documentId),
    ).toEqual(substituted);
  },
);

testApiClient("writer projection primes must describe the primed id", () => {
  const client = new ApiClient(apiBaseUrl);
  const containerProjection = createContainerWriterProjectionResponse();
  const documentProjection = createDocumentWriterProjectionResponse();

  expect(() =>
    client.primeContainerWriterProjection("other", containerProjection),
  ).toThrow("does not describe other");
  expect(() =>
    client.primeDocumentWriterProjection("other", documentProjection),
  ).toThrow("does not describe other");
  // A relabeled seed carries the requested top-level id over a foreign
  // manifest, state, and KEK; it must fail the same binding a fetch does.
  expect(() =>
    client.primeContainerWriterProjection("other", {
      ...containerProjection,
      containerId: "other",
    }),
  ).toThrow("does not describe other");
  expect(() =>
    client.primeDocumentWriterProjection(
      "other",
      relabelDocumentProjection(documentProjection, "other"),
    ),
  ).toThrow("does not describe other");

  client.primeContainerWriterProjection(
    containerProjection.containerId,
    containerProjection,
  );
  client.primeDocumentWriterProjection(
    documentProjection.documentId,
    documentProjection,
  );
});
