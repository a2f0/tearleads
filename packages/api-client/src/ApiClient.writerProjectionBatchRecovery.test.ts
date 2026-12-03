import { expect } from "bun:test";
import {
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createContainerWriterProjectionResponse,
  createDocumentSyncRequest,
  createDocumentSyncResponse,
  createDocumentWriterProjectionResponse,
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import {
  encodeSingleContainerProjectionBatch,
  encodeSingleDocumentProjectionBatch,
} from "../test/helpers/writerProjectionWireTestHelpers";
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
    let postCalls = 0;

    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async () => {
          postCalls += 1;
          if (postCalls === 1) {
            postStarted.resolve();
            await gate.promise;
            return HttpResponse.json(
              encodeSingleContainerProjectionBatch(cSignedOut),
            );
          }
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
    expect(postCalls).toBe(2);
  },
);

testApiClient(
  "document coalescer falls back per entry to 1-item POST on shape failures and surfaces 405 without fallback",
  async () => {
    const c1 = containerFixture("doc-fb-c-1");
    const d1 = documentFixture("doc-fb-1", c1);
    const d2 = documentFixture("doc-fb-2", c1);
    const byId = new Map([
      [d1.documentId, d1],
      [d2.documentId, d2],
    ]);
    let singleFallbackCalls = 0;

    server.use(
      http.post(
        `${apiBaseUrl}/documents/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { documentIds: string[] };
          if (body.documentIds.length === 1) {
            singleFallbackCalls += 1;
          }
          return HttpResponse.json(
            { error: "Method not allowed" },
            { status: 405 },
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const [m1, m2] = await Promise.all([
      client.getDocumentWriterProjectionResult(d1.documentId, {
        reportErrors: false,
      }),
      client.getDocumentWriterProjectionResult(d2.documentId, {
        reportErrors: false,
      }),
    ]);
    expect(m1).toMatchObject({ ok: false, status: 405 });
    expect(m2).toMatchObject({ ok: false, status: 405 });
    expect(singleFallbackCalls).toBe(0);

    server.use(
      http.post(
        `${apiBaseUrl}/documents/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { documentIds: string[] };
          if (body.documentIds.length > 1) {
            return HttpResponse.json({ malformed: true }, { status: 200 });
          }
          singleFallbackCalls += 1;
          const id = body.documentIds[0] ?? "";
          const match = byId.get(id);
          if (!match) {
            return HttpResponse.json({ error: "missing" }, { status: 404 });
          }
          return HttpResponse.json(encodeSingleDocumentProjectionBatch(match));
        },
      ),
    );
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
    expect(singleFallbackCalls).toBe(2);
  },
);

testApiClient(
  "queryContainerWriterProjections bounds multi-slice concurrency and per-slice fallback POST concurrency",
  async () => {
    const items = Array.from({ length: 70 }, (_, idx) =>
      containerFixture(`multi-slice-c-${idx}`),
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
          const first = items[0];
          if (!first) throw new Error("missing first fixture");
          return HttpResponse.json(
            encodeContainerWriterProjectionBatch({
              policyEvidenceByOrganization: {
                [first.organizationId]: first.policyEvidence,
              },
              results: body.containerIds.map((id) => {
                const match = byId.get(id);
                if (!match) throw new Error(`missing fixture ${id}`);
                return { containerId: id, projection: match };
              }),
            }),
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
    const base = createDocumentWriterProjectionResponse();
    const orgId =
      base.authorizingContainerPaths[0]?.organizationId ?? "org-batch";
    const docFixture = (id: string) => ({
      ...base,
      contentKeyBundle: { ...base.contentKeyBundle, documentId: id },
      documentId: id,
      documentKekTargets: { ...base.documentKekTargets, documentId: id },
      documentManifest: {
        ...base.documentManifest,
        manifest: { objectId: id, objectKind: "document" },
        manifestHash: `manifest-${id}`,
        state: { documentId: id },
      },
    });
    const batchDocIds: string[][] = [];
    server.use(
      http.post(
        `${apiBaseUrl}/documents/writer-projections/query`,
        async ({ request }) => {
          const body = (await request.json()) as { documentIds: string[] };
          batchDocIds.push(body.documentIds);
          return HttpResponse.json(
            encodeDocumentWriterProjectionBatch({
              policyEvidenceByOrganization: { [orgId]: base.policyEvidence },
              results: body.documentIds.map((id) => {
                const { policyEvidence: _unused, ...projection } =
                  docFixture(id);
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
