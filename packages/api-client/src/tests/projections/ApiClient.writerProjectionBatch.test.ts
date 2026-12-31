import { expect } from "bun:test";
import {
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
  rejectDecodedProjection,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createContainerProjectionFixture,
  createDocumentProjectionFixture,
  encodeContainerProjectionBatchForIds,
  encodeSingleContainerProjectionBatch,
  projectionQueryRoute,
  serveMalformedProjectionBatchWithSingleFallback,
  serveProjectionBatchStatus,
} from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";

function createContainerFixturePair(firstId: string, secondId: string) {
  const first = createContainerProjectionFixture(firstId);
  const second = createContainerProjectionFixture(secondId);
  const byId = new Map([
    [first.containerId, first],
    [second.containerId, second],
  ]);
  return { byId, first, second };
}

testApiClient(
  "concurrent container projection result reads coalesce onto POST /containers/writer-projections/query and single reads send 1-item POSTs",
  async () => {
    const cSolo = createContainerProjectionFixture("container-solo");
    const c1 = createContainerProjectionFixture("container-1");
    const c2 = createContainerProjectionFixture("container-2");
    const missingId = "container-missing";
    const seenMethods: string[] = [];

    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { containerIds: string[] };
          seenMethods.push(`POST:${body.containerIds.join(",")}`);
          if (
            body.containerIds.length === 1 &&
            body.containerIds[0] === cSolo.containerId
          ) {
            return HttpResponse.json(
              encodeSingleContainerProjectionBatch(cSolo),
            );
          }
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
      `POST:${cSolo.containerId}`,
      `POST:${c1.containerId},${c2.containerId},${missingId}`,
    ]);
  },
);

testApiClient(
  "queryContainerWriterProjections decodes bound metadataDocument and warms the container projection cache",
  async () => {
    const c1 = createContainerProjectionFixture("container-meta-1");
    const doc1 = createDocumentProjectionFixture("doc-meta-1", c1);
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
    expect(postCalls).toBe(1);
  },
);

testApiClient(
  "queryContainerWriterProjections falls back per target to 1-item POST on shape failure and does not fall back on 404",
  async () => {
    const {
      byId,
      first: c1,
      second: c2,
    } = createContainerFixturePair(
      "container-fallback-1",
      "container-fallback-2",
    );
    const fallbackIds: string[] = [];

    serveMalformedProjectionBatchWithSingleFallback("container", byId, (id) =>
      fallbackIds.push(id),
    );

    const client = new ApiClient(apiBaseUrl);
    const results = await client.queryContainerWriterProjections([
      { id: c1.containerId },
      { id: c2.containerId },
    ]);
    expect(fallbackIds.sort()).toEqual([c1.containerId, c2.containerId].sort());
    expect(results.get(c1.containerId)).toEqual({
      containerId: c1.containerId,
      projection: c1,
    });
    expect(results.get(c2.containerId)).toEqual({
      containerId: c2.containerId,
      projection: c2,
    });

    fallbackIds.length = 0;
    serveProjectionBatchStatus("container", 404, "Not Found", (id) =>
      fallbackIds.push(id),
    );
    const notFound = await client.queryContainerWriterProjections([
      { id: "container-404-1" },
      { id: "container-404-2" },
    ]);
    expect(notFound.size).toBe(0);
    expect(fallbackIds).toEqual([]);
  },
);

testApiClient(
  "concurrent document projection result reads coalesce onto POST /documents/writer-projections/query",
  async () => {
    const c1 = createContainerProjectionFixture("container-doc-1");
    const d1 = createDocumentProjectionFixture("doc-1", c1);
    const d2 = createDocumentProjectionFixture("doc-2", c1);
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
      createContainerProjectionFixture(`chunk-c-${idx}`),
    );
    const byId = new Map(items.map((item) => [item.containerId, item]));
    const batchSizes: number[] = [];

    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { containerIds: string[] };
          batchSizes.push(body.containerIds.length);
          return HttpResponse.json(
            encodeContainerProjectionBatchForIds(body.containerIds, byId),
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
      method: "POST",
      ok: false,
      path: "/containers/writer-projections/query",
      status: 500,
    });
    expect(retiredRes).toMatchObject({ kind: "cancelled", ok: false });
  },
);

testApiClient(
  "a projection a verifier refused is read again instead of served from cache",
  async () => {
    const served = createContainerProjectionFixture("refused-c-1");
    const calls: CapturedHttpCall[] = [];
    server.use(projectionQueryRoute("container", calls, served));
    const client = new ApiClient(apiBaseUrl);
    const read = () => client.getContainerWriterProjection(served.containerId);
    const first = await read();
    if (!first) throw new Error("projection did not load");
    expect(await read()).toBe(first);
    expect(calls).toHaveLength(1);
    rejectDecodedProjection(first);
    expect(await read()).toEqual(first);
    expect(calls).toHaveLength(2);
  },
);

testApiClient(
  "coalescer falls back per entry to 1-item POST on multi-item shape failure and surfaces 404 without fallback",
  async () => {
    const {
      byId,
      first: c1,
      second: c2,
    } = createContainerFixturePair("fallback-c-1", "fallback-c-2");
    let singleFallbackCount = 0;

    serveProjectionBatchStatus("container", 404, "Not Found", () => {
      singleFallbackCount += 1;
    });

    const client = new ApiClient(apiBaseUrl);
    const readPair = (firstId: string, secondId: string) =>
      Promise.all([
        client.getContainerWriterProjectionResult(firstId, {
          reportErrors: false,
        }),
        client.getContainerWriterProjectionResult(secondId, {
          reportErrors: false,
        }),
      ]);
    const [r1, r2] = await readPair(c1.containerId, c2.containerId);
    expect(r1).toMatchObject({ ok: false, status: 404 });
    expect(r2).toMatchObject({ ok: false, status: 404 });
    expect(singleFallbackCount).toBe(0);

    // Shape failure on batch isolates via 1-item POST fallback.
    const c3 = createContainerProjectionFixture("fallback-c-3");
    const c4 = createContainerProjectionFixture("fallback-c-4");
    byId.set(c3.containerId, c3);
    byId.set(c4.containerId, c4);
    serveMalformedProjectionBatchWithSingleFallback("container", byId, () => {
      singleFallbackCount += 1;
    });
    const [r3, r4] = await readPair(c3.containerId, c4.containerId);
    expect(r3).toEqual({ data: c3, ok: true });
    expect(r4).toEqual({ data: c4, ok: true });
    expect(singleFallbackCount).toBe(2);
  },
);
