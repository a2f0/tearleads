import { expect } from "bun:test";
import {
  encodeContainerWriterProjection,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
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
  "concurrent container projection result reads coalesce onto POST /containers/writer-projections/query while single reads stay GET",
  async () => {
    const cSolo = containerFixture("container-solo");
    const c1 = containerFixture("container-1");
    const c2 = containerFixture("container-2");
    const missingId = "container-missing";
    const seenMethods: string[] = [];

    server.use(
      http.get(
        `${apiBaseUrl}/containers/:containerId/writer-projection`,
        ({ params }) => {
          seenMethods.push(`GET:${String(Reflect.get(params, "containerId"))}`);
          return HttpResponse.json(encodeContainerWriterProjection(cSolo));
        },
      ),
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { containerIds: string[] };
          seenMethods.push(`POST:${body.containerIds.join(",")}`);
          return HttpResponse.json(
            encodeContainerWriterProjectionBatch({
              policyEvidenceByOrganization: {
                [c1.organizationId]: c1.policyEvidence,
              },
              results: [
                { containerId: c1.containerId, projection: c1 },
                { containerId: c2.containerId, projection: c2 },
                {
                  containerId: missingId,
                  failure: {
                    code: "container_not_found",
                    error: "Container not found",
                    status: 404,
                  },
                },
              ],
            }),
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const solo = await client.getContainerWriterProjectionResult(
      cSolo.containerId,
      { reportErrors: false },
    );
    expect(solo).toEqual({ data: cSolo, ok: true });

    const [r1, r2, rMissing] = await Promise.all([
      client.getContainerWriterProjectionResult(c1.containerId, {
        reportErrors: false,
      }),
      client.getContainerWriterProjectionResult(c2.containerId, {
        reportErrors: false,
      }),
      client.getContainerWriterProjectionResult(missingId, {
        reportErrors: false,
      }),
    ]);
    expect(r1).toEqual({ data: c1, ok: true });
    expect(r2).toEqual({ data: c2, ok: true });
    expect(rMissing).toMatchObject({
      code: "container_not_found",
      kind: "http",
      ok: false,
      status: 404,
    });
    expect(seenMethods).toEqual([
      `GET:${cSolo.containerId}`,
      `POST:${c1.containerId},${c2.containerId},${missingId}`,
    ]);
  },
);

testApiClient(
  "queryContainerWriterProjections decodes bound metadataDocument and warms the container projection cache",
  async () => {
    const c1 = containerFixture("container-meta-1");
    const doc1 = documentFixture("doc-meta-1", c1);
    const {
      authorizingContainerPaths: _unusedPaths,
      policyEvidence: _unusedPolicy,
      ...compactDoc
    } = doc1;
    let postCalls = 0;

    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () => {
        postCalls += 1;
        return HttpResponse.json(
          encodeContainerWriterProjectionBatch({
            policyEvidenceByOrganization: {
              [c1.organizationId]: c1.policyEvidence,
            },
            results: [
              {
                containerId: c1.containerId,
                metadataDocument: compactDoc,
                projection: c1,
              },
            ],
          }),
        );
      }),
      http.get(`${apiBaseUrl}/containers/:containerId/writer-projection`, () =>
        HttpResponse.json({ error: "unexpected GET" }, { status: 500 }),
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const results = await client.queryContainerWriterProjections(
      [{ id: c1.containerId }],
      { includeMetadataDocument: true },
    );
    const entry = results.get(c1.containerId);
    expect(entry).toEqual({
      containerId: c1.containerId,
      metadataDocument: doc1,
      projection: c1,
    });
    expect(postCalls).toBe(1);

    const cached = await client.getContainerWriterProjection(c1.containerId);
    expect(cached).toEqual(c1);
  },
);

testApiClient(
  "concurrent document projection result reads coalesce onto POST /documents/writer-projections/query",
  async () => {
    const c1 = containerFixture("container-doc-1");
    const d1 = documentFixture("doc-1", c1);
    const d2 = documentFixture("doc-2", c1);
    const { policyEvidence: _p1, ...d1Body } = d1;
    const { policyEvidence: _p2, ...d2Body } = d2;

    server.use(
      http.post(`${apiBaseUrl}/documents/writer-projections/query`, () =>
        HttpResponse.json(
          encodeDocumentWriterProjectionBatch({
            policyEvidenceByOrganization: {
              [c1.organizationId]: c1.policyEvidence,
            },
            results: [
              {
                documentId: d1.documentId,
                organizationId: c1.organizationId,
                projection: d1Body,
              },
              {
                documentId: d2.documentId,
                organizationId: c1.organizationId,
                projection: d2Body,
              },
            ],
          }),
        ),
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
  },
);
