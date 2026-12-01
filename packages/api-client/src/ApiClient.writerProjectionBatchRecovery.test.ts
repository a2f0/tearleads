import { expect } from "bun:test";
import {
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjection,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { ApiClient } from "./ApiClient";

function containerFixture(id: string) {
  const base = createContainerWriterProjectionResponse();
  return {
    ...base,
    containerId: id,
    containerKeks: base.containerKeks.map((kek) => ({
      ...kek,
      accessManifestHash: `manifest-${id}`,
      containerId: id,
      keyEpoch: { ...kek.keyEpoch, containerId: id },
    })),
    path: base.path.map((entry) => ({
      ...entry,
      manifest: { objectId: id, objectKind: "container" },
      manifestHash: `manifest-${id}`,
      state: { containerId: id },
    })),
  };
}

function documentFixture(
  id: string,
  container: ReturnType<typeof containerFixture>,
) {
  const base = createDocumentWriterProjectionResponse();
  return {
    ...base,
    authorizingContainerPaths: [container],
    contentKeyBundle: { ...base.contentKeyBundle, documentId: id },
    documentId: id,
    documentKekTargets: { ...base.documentKekTargets, documentId: id },
    documentManifest: {
      ...base.documentManifest,
      manifest: { objectId: id, objectKind: "document" },
      manifestHash: `doc-manifest-${id}`,
      state: { documentId: id },
    },
    policyEvidence: container.policyEvidence,
  };
}

testApiClient(
  "POST batch read continues across a 202 preparation response and never caches across session sign-out",
  async () => {
    const c1 = containerFixture("prep-c-1");
    let attempts = 0;

    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () => {
        attempts += 1;
        if (attempts === 1) {
          return HttpResponse.json(
            {
              code: "principal_history_preparation_pending",
              committed: false,
              progressToken: "a".repeat(64),
            },
            { status: 202 },
          );
        }
        return HttpResponse.json(
          encodeContainerWriterProjectionBatch({
            policyEvidenceByOrganization: {
              [c1.organizationId]: c1.policyEvidence,
            },
            results: [{ containerId: c1.containerId, projection: c1 }],
          }),
        );
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    const prepared = await client.queryContainerWriterProjections([
      { id: c1.containerId },
    ]);
    expect(attempts).toBe(2);
    expect(prepared.get(c1.containerId)).toEqual({
      containerId: c1.containerId,
      projection: c1,
    });

    // Sign-out mid-flight must not populate the container projection cache.
    const cSignedOut = containerFixture("signed-out-c-1");
    const postStarted = createDeferred<void>();
    const gate = createDeferred<void>();
    let fallbackGetCalls = 0;

    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async () => {
          postStarted.resolve();
          await gate.promise;
          return HttpResponse.json(
            encodeContainerWriterProjectionBatch({
              policyEvidenceByOrganization: {
                [cSignedOut.organizationId]: cSignedOut.policyEvidence,
              },
              results: [
                { containerId: cSignedOut.containerId, projection: cSignedOut },
              ],
            }),
          );
        },
      ),
      http.get(
        `${apiBaseUrl}/containers/:containerId/writer-projection`,
        () => {
          fallbackGetCalls += 1;
          return HttpResponse.json({ error: "missing" }, { status: 404 });
        },
      ),
    );

    client.setAuthToken("token-1");
    const inFlight = client.queryContainerWriterProjections([
      { id: cSignedOut.containerId },
    ]);
    await postStarted.promise;
    client.setAuthToken(null);
    gate.resolve();
    const afterSignOut = await inFlight;
    expect(afterSignOut.size).toBe(0);

    await client.getContainerWriterProjectionResult(cSignedOut.containerId, {
      reportErrors: false,
    });
    expect(fallbackGetCalls).toBe(1);
  },
);

testApiClient(
  "document coalescer falls back per entry to singular GET on 404, 405, or shape failures",
  async () => {
    const c1 = containerFixture("doc-fb-c-1");
    const d1 = documentFixture("doc-fb-1", c1);
    const d2 = documentFixture("doc-fb-2", c1);
    const byId = new Map([
      [d1.documentId, d1],
      [d2.documentId, d2],
    ]);
    let getCalls = 0;

    server.use(
      http.post(`${apiBaseUrl}/documents/writer-projections/query`, () =>
        HttpResponse.json({ error: "Method not allowed" }, { status: 405 }),
      ),
      http.get(
        `${apiBaseUrl}/documents/:documentId/writer-projection`,
        ({ params }) => {
          getCalls += 1;
          const id = String(Reflect.get(params, "documentId"));
          const match = byId.get(id);
          if (!match)
            return HttpResponse.json({ error: "missing" }, { status: 404 });
          return HttpResponse.json(encodeDocumentWriterProjection(match));
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const [r1, r2] = await Promise.all([
      client.getDocumentWriterProjectionResult(d1.documentId, {
        reportErrors: false,
      }),
      client.getDocumentWriterProjectionResult(d2.documentId, {
        reportErrors: false,
      }),
    ]);
    expect(r1).toEqual({ data: d1, ok: true });
    expect(r2).toEqual({ data: d2, ok: true });
    expect(getCalls).toBe(2);
  },
);
