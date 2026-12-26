import { expect } from "bun:test";
import { encodeDocumentWriterProjectionBatch } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createDocumentSyncRequest,
  createDocumentSyncResponse,
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import {
  createContainerProjectionFixture,
  createDocumentProjectionFixture,
  encodeContainerProjectionBatchForIds,
  encodeSingleContainerProjectionBatch,
  holdProjectionQuery,
  serveMalformedProjectionBatchWithSingleFallback,
  serveProjectionBatchStatus,
} from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";

testApiClient(
  "POST batch read continues across a 202 preparation response and never caches across session sign-out",
  async () => {
    const c1 = createContainerProjectionFixture("prep-c-1");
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
        return HttpResponse.json(encodeSingleContainerProjectionBatch(c1));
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
    const cSignedOut = createContainerProjectionFixture("signed-out-c-1");
    const held = holdProjectionQuery("container", cSignedOut, () =>
      HttpResponse.json({ error: "missing" }, { status: 404 }),
    );

    client.setAuthToken("token-1");
    const inFlight = client.queryContainerWriterProjections([
      { id: cSignedOut.containerId },
    ]);
    await held.started;
    client.setAuthToken(null);
    held.release();
    const afterSignOut = await inFlight;
    expect(afterSignOut.size).toBe(0);

    await client.getContainerWriterProjectionResult(cSignedOut.containerId, {
      reportErrors: false,
    });
    expect(held.calls).toHaveLength(2);
  },
);

testApiClient(
  "document coalescer falls back per entry to 1-item POST on shape failures and surfaces 405 without fallback",
  async () => {
    const c1 = createContainerProjectionFixture("doc-fb-c-1");
    const d1 = createDocumentProjectionFixture("doc-fb-1", c1);
    const d2 = createDocumentProjectionFixture("doc-fb-2", c1);
    const byId = new Map([
      [d1.documentId, d1],
      [d2.documentId, d2],
    ]);
    let singleFallbackCalls = 0;

    serveProjectionBatchStatus("document", 405, "Method not allowed", () => {
      singleFallbackCalls += 1;
    });

    const client = new ApiClient(apiBaseUrl);
    const readPair = () =>
      Promise.all([
        client.getDocumentWriterProjectionResult(d1.documentId, {
          reportErrors: false,
        }),
        client.getDocumentWriterProjectionResult(d2.documentId, {
          reportErrors: false,
        }),
      ]);
    const [m1, m2] = await readPair();
    expect(m1).toMatchObject({ ok: false, status: 405 });
    expect(m2).toMatchObject({ ok: false, status: 405 });
    expect(singleFallbackCalls).toBe(0);

    serveMalformedProjectionBatchWithSingleFallback("document", byId, () => {
      singleFallbackCalls += 1;
    });
    const [r1, r2] = await readPair();
    expect(r1).toEqual({ data: d1, ok: true });
    expect(r2).toEqual({ data: d2, ok: true });
    expect(singleFallbackCalls).toBe(2);
  },
);

testApiClient(
  "queryContainerWriterProjections bounds multi-slice concurrency and per-slice fallback POST concurrency",
  async () => {
    const items = Array.from({ length: 70 }, (_, idx) =>
      createContainerProjectionFixture(`multi-slice-c-${idx}`),
    );
    const byId = new Map(items.map((item) => [item.containerId, item]));
    let inFlightSlices = 0;
    let peakSlices = 0;
    let sliceIndex = 0;
    let inFlightFallbackPosts = 0;
    let peakFallbackPosts = 0;

    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { containerIds: string[] };
          if (body.containerIds.length === 1) {
            inFlightFallbackPosts += 1;
            peakFallbackPosts = Math.max(
              peakFallbackPosts,
              inFlightFallbackPosts,
            );
            await new Promise((resolve) => setTimeout(resolve, 2));
            inFlightFallbackPosts -= 1;
            const id = body.containerIds[0] ?? "";
            const match = byId.get(id);
            if (!match) {
              return HttpResponse.json({ error: "missing" }, { status: 404 });
            }
            return HttpResponse.json(
              encodeSingleContainerProjectionBatch(match),
            );
          }
          sliceIndex += 1;
          const currentSlice = sliceIndex;
          inFlightSlices += 1;
          peakSlices = Math.max(peakSlices, inFlightSlices);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlightSlices -= 1;
          if (currentSlice === 2) {
            return HttpResponse.json({ malformed: true }, { status: 200 });
          }
          return HttpResponse.json(
            encodeContainerProjectionBatchForIds(body.containerIds, byId),
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const resolved = await client.queryContainerWriterProjections(
      items.map((item) => ({ id: item.containerId })),
    );
    expect(resolved.size).toBe(70);
    expect(peakSlices).toBeLessThanOrEqual(2);
    expect(peakFallbackPosts).toBeLessThanOrEqual(4);
  },
);

testApiClient(
  "holdDocumentPullBatchSlot coalesces staggered document writer-projection reads and flushes mixed cache-hit waves without timer delay",
  async () => {
    const container = createContainerProjectionFixture("container-1");
    const orgId = container.organizationId;
    const batchDocIds: string[][] = [];
    server.use(
      http.post(
        `${apiBaseUrl}/documents/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { documentIds: string[] };
          batchDocIds.push(body.documentIds);
          return HttpResponse.json(
            encodeDocumentWriterProjectionBatch({
              policyEvidenceByOrganization: {
                [orgId]: container.policyEvidence,
              },
              results: body.documentIds.map((id) => {
                const { policyEvidence: _unused, ...projection } =
                  createDocumentProjectionFixture(id, container);
                return { documentId: id, organizationId: orgId, projection };
              }),
            }),
          );
        },
      ),
      http.post(`${apiBaseUrl}/documents/pulls/query`, async ({ request }) => {
        const body = (await request.json()) as {
          items: Array<{ documentId: string }>;
        };
        return HttpResponse.json({
          results: body.items.map((item) => ({
            documentId: item.documentId,
            sync: {
              ...createDocumentSyncResponse(),
              documentId: item.documentId,
            },
          })),
        });
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    const releases = Array.from({ length: 3 }, () =>
      client.holdDocumentPullBatchSlot(),
    );
    const results = await Promise.all(
      ["stagger-doc-1", "stagger-doc-2", "stagger-doc-3"].map(
        async (id, idx) => {
          for (let tick = 0; tick <= idx * 2; tick += 1) {
            await Promise.resolve();
          }
          try {
            return await client.getDocumentWriterProjectionResult(id, {
              reportErrors: false,
            });
          } finally {
            releases[idx]?.();
          }
        },
      ),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(batchDocIds).toEqual([
      ["stagger-doc-1", "stagger-doc-2", "stagger-doc-3"],
    ]);

    batchDocIds.length = 0;
    const mixedReleases = Array.from({ length: 3 }, () =>
      client.holdDocumentPullBatchSlot(),
    );
    await Promise.all([
      (async () => {
        try {
          const cached = await client.getDocumentWriterProjectionResult(
            "stagger-doc-1",
            { reportErrors: false },
          );
          expect(cached.ok).toBe(true);
          await client.syncDocumentResult(
            "stagger-doc-1",
            createDocumentSyncRequest(),
          );
        } finally {
          mixedReleases[0]?.();
        }
      })(),
      ...(["cold-doc-2", "cold-doc-3"] as const).map(async (id, idx) => {
        await Promise.resolve();
        try {
          const proj = await client.getDocumentWriterProjectionResult(id, {
            reportErrors: false,
          });
          expect(proj.ok).toBe(true);
          await client.syncDocumentResult(id, createDocumentSyncRequest());
        } finally {
          mixedReleases[idx + 1]?.();
        }
      }),
    ]);
    expect(batchDocIds).toEqual([["cold-doc-2", "cold-doc-3"]]);
  },
);
