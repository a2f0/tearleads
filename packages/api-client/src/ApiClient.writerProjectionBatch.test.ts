import { expect } from "bun:test";
import {
  encodeContainerWriterProjection,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import { toServedAccessManifestBundle } from "@tearleads/validators/util";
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
  "queryContainerWriterProjections falls back per target to GET on shape failure and does not fall back on 404",
  async () => {
    const c1 = containerFixture("container-fallback-1");
    const c2 = containerFixture("container-fallback-2");
    const getIds: string[] = [];

    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () =>
        HttpResponse.json({ malformed: true }, { status: 200 }),
      ),
      http.get(
        `${apiBaseUrl}/containers/:containerId/writer-projection`,
        ({ params }) => {
          const id = String(Reflect.get(params, "containerId"));
          getIds.push(id);
          return HttpResponse.json(
            encodeContainerWriterProjection(id === c1.containerId ? c1 : c2),
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const results = await client.queryContainerWriterProjections([
      { id: c1.containerId },
      { id: c2.containerId },
    ]);
    expect(getIds.sort()).toEqual([c1.containerId, c2.containerId].sort());
    expect(results.get(c1.containerId)).toEqual({
      containerId: c1.containerId,
      projection: c1,
    });
    expect(results.get(c2.containerId)).toEqual({
      containerId: c2.containerId,
      projection: c2,
    });

    getIds.length = 0;
    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () =>
        HttpResponse.json({ error: "Not Found" }, { status: 404 }),
      ),
    );
    const notFound = await client.queryContainerWriterProjections([
      { id: "container-404-1" },
      { id: "container-404-2" },
    ]);
    expect(notFound.size).toBe(0);
    expect(getIds).toEqual([]);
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

testApiClient(
  "coalescer chunks batches above 32 items, propagates whole-batch failures, and retires cancelled callers",
  async () => {
    const items = Array.from({ length: 35 }, (_, idx) =>
      containerFixture(`chunk-c-${idx}`),
    );
    const batchSizes: number[] = [];

    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { containerIds: string[] };
          batchSizes.push(body.containerIds.length);
          const firstItem = items[0];
          if (!firstItem) throw new Error("missing item");
          return HttpResponse.json(
            encodeContainerWriterProjectionBatch({
              policyEvidenceByOrganization: {
                [firstItem.organizationId]: firstItem.policyEvidence,
              },
              results: body.containerIds.map((id) => {
                const match = items.find((c) => c.containerId === id);
                if (!match) throw new Error(`missing fixture ${id}`);
                return { containerId: id, projection: match };
              }),
            }),
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const results = await Promise.all(
      items.map((c) =>
        client.getContainerWriterProjectionResult(c.containerId, {
          reportErrors: false,
        }),
      ),
    );
    expect(batchSizes).toEqual([32, 3]);
    expect(results.every((r) => r.ok)).toBe(true);

    // Whole-batch 500 + mid-flight caller retirement
    let secondStillCurrent = true;
    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () => {
        secondStillCurrent = false;
        return HttpResponse.json({ error: "boom" }, { status: 500 });
      }),
    );

    const [activeRes, retiredRes] = await Promise.all([
      client.getContainerWriterProjectionResult("fail-1", {
        reportErrors: false,
      }),
      client.getContainerWriterProjectionResult("fail-2", {
        reportErrors: false,
        stillCurrent: () => secondStillCurrent,
      }),
    ]);
    expect(activeRes).toMatchObject({
      method: "GET",
      ok: false,
      path: "/containers/fail-1/writer-projection",
      status: 500,
    });
    expect(retiredRes).toMatchObject({ kind: "cancelled", ok: false });
  },
);

testApiClient(
  "citation-hinted batch read falls back to plain request on shape mismatch",
  async () => {
    const validHash = "a".repeat(64);
    const c1 = {
      ...containerFixture("cited-c-1"),
      path: [
        {
          event: {
            body: { eventType: "container.create" },
            event: { eventType: "container.create" },
            eventHash: "e".repeat(64),
          },
          manifest: { objectId: "cited-c-1", objectKind: "container" },
          manifestHash: validHash,
          state: { containerId: "cited-c-1" },
        },
      ],
    };
    const seenKnownCounts: number[] = [];

    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as {
            knownCitations?: { manifests?: string[] };
          };
          const count = body.knownCitations?.manifests?.length ?? 0;
          seenKnownCounts.push(count);
          if (count > 0) {
            // Dishonestly omit an unheld manifest hash to trigger shape fallback.
            const full = encodeContainerWriterProjectionBatch({
              policyEvidenceByOrganization: {
                [c1.organizationId]: c1.policyEvidence,
              },
              results: [{ containerId: c1.containerId, projection: c1 }],
            });
            return HttpResponse.json({
              ...full,
              bundles: {},
              omittedBundles: ["f".repeat(64)],
            });
          }
          return HttpResponse.json(
            encodeContainerWriterProjectionBatch({
              policyEvidenceByOrganization: {
                [c1.organizationId]: c1.policyEvidence,
              },
              results: [{ containerId: c1.containerId, projection: c1 }],
            }),
          );
        },
      ),
    );

    const leaf = c1.path[0];
    if (!leaf) throw new Error("missing leaf");
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations({
      cite: async () => [toServedAccessManifestBundle(leaf)],
    });
    const res = await client.queryContainerWriterProjections([
      { id: c1.containerId },
    ]);
    expect(seenKnownCounts).toEqual([1, 0]);
    expect(res.get(c1.containerId)).toMatchObject({
      containerId: c1.containerId,
    });
  },
);

testApiClient(
  "coalescer falls back per entry to singular GET on single-item shape failure and surfaces 404 without fallback",
  async () => {
    const c1 = containerFixture("fallback-c-1");
    const c2 = containerFixture("fallback-c-2");
    const byId = new Map([
      [c1.containerId, c1],
      [c2.containerId, c2],
    ]);
    let getCount = 0;

    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () =>
        HttpResponse.json({ error: "Not found" }, { status: 404 }),
      ),
      http.get(
        `${apiBaseUrl}/containers/:containerId/writer-projection`,
        ({ params }) => {
          getCount += 1;
          const id = String(Reflect.get(params, "containerId"));
          const match = byId.get(id);
          if (!match)
            return HttpResponse.json({ error: "missing" }, { status: 404 });
          return HttpResponse.json(encodeContainerWriterProjection(match));
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const [r1, r2] = await Promise.all([
      client.getContainerWriterProjectionResult(c1.containerId, {
        reportErrors: false,
      }),
      client.getContainerWriterProjectionResult(c2.containerId, {
        reportErrors: false,
      }),
    ]);
    expect(r1).toMatchObject({ ok: false, status: 404 });
    expect(r2).toMatchObject({ ok: false, status: 404 });
    expect(getCount).toBe(0);

    // Shape failure on batch isolates via singular GET fallback.
    const c3 = containerFixture("fallback-c-3");
    const c4 = containerFixture("fallback-c-4");
    byId.set(c3.containerId, c3);
    byId.set(c4.containerId, c4);
    server.use(
      http.post(`${apiBaseUrl}/containers/writer-projections/query`, () =>
        HttpResponse.json({ malformed: true }, { status: 200 }),
      ),
    );
    const [r3, r4] = await Promise.all([
      client.getContainerWriterProjectionResult(c3.containerId, {
        reportErrors: false,
      }),
      client.getContainerWriterProjectionResult(c4.containerId, {
        reportErrors: false,
      }),
    ]);
    expect(r3).toEqual({ data: c3, ok: true });
    expect(r4).toEqual({ data: c4, ok: true });
    expect(getCount).toBe(2);
  },
);
