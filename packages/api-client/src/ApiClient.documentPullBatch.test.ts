import { expect } from "bun:test";
import { documentSyncOperation } from "@tearleads/validators/operation";
import { MAX_DOCUMENT_PULL_BATCH_ITEMS } from "@tearleads/validators/request";
import { encodeDocumentWriterProjectionBatch } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createDocumentSyncRequest,
  createDocumentSyncResponse,
  createDocumentWriterProjectionResponse,
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { ApiClient } from "./ApiClient";
import { ApiRequestMetrics } from "./apiRequestMetrics";

function syncResponseFor(documentId: string) {
  return {
    ...createDocumentSyncResponse(),
    documentId,
  };
}

testApiClient(
  "single pulls stay on POST /documents/:id/sync while concurrent read-only pulls coalesce onto POST /documents/pulls/query",
  async () => {
    const seen: string[] = [];
    const metrics = new ApiRequestMetrics();
    const client = new ApiClient(apiBaseUrl, {
      getIdentity: () => "alice",
      metrics,
    });
    let activeDuringBatch: boolean[] = [];

    server.use(
      http.post(`${apiBaseUrl}/documents/:documentId/sync`, ({ params }) => {
        const docId = String(Reflect.get(params, "documentId"));
        seen.push(`SINGLE:${docId}`);
        return HttpResponse.json(syncResponseFor(docId));
      }),
      http.post(`${apiBaseUrl}/documents/pulls/query`, async ({ request }) => {
        const body = (await request.json()) as {
          items: Array<{ documentId: string }>;
        };
        seen.push(
          `BATCH:${body.items.map((item) => item.documentId).join(",")}`,
        );
        activeDuringBatch = body.items.map((item) =>
          metrics.isResourceInFlight(
            "alice",
            documentSyncOperation,
            item.documentId,
          ),
        );
        return HttpResponse.json({
          results: body.items.map((item) => ({
            documentId: item.documentId,
            sync: syncResponseFor(item.documentId),
          })),
        });
      }),
    );

    const solo = await client.syncDocumentResult(
      "doc-solo",
      createDocumentSyncRequest(),
    );
    expect(solo.ok).toBe(true);
    expect(seen).toEqual(["SINGLE:doc-solo"]);

    seen.length = 0;
    const [r1, r2, rDup] = await Promise.all([
      client.syncDocumentResult("doc-1", createDocumentSyncRequest()),
      client.syncDocumentResult("doc-2", createDocumentSyncRequest()),
      client.syncDocumentResult("doc-1", createDocumentSyncRequest()),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(rDup.ok).toBe(true);
    expect([...seen].sort()).toEqual(["BATCH:doc-1,doc-2", "SINGLE:doc-1"]);
    expect(activeDuringBatch).toEqual([true, true]);
    expect(
      metrics.isResourceInFlight("alice", documentSyncOperation, "doc-1"),
    ).toBe(false);
  },
);

testApiClient(
  "holdDocumentPullBatchSlot coalesces staggered async planners into full 32-item batches without timer sleep",
  async () => {
    const batchSizes: number[] = [];
    server.use(
      http.post(`${apiBaseUrl}/documents/pulls/query`, async ({ request }) => {
        const body = (await request.json()) as {
          items: Array<{ documentId: string }>;
        };
        batchSizes.push(body.items.length);
        return HttpResponse.json({
          results: body.items.map((item) => ({
            documentId: item.documentId,
            sync: syncResponseFor(item.documentId),
          })),
        });
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    const count = MAX_DOCUMENT_PULL_BATCH_ITEMS + 3;
    const releases = Array.from({ length: count }, () =>
      client.holdDocumentPullBatchSlot(),
    );
    const promises = Array.from({ length: count }, async (_, index) => {
      for (let tick = 0; tick <= index % 5; tick += 1) {
        await Promise.resolve();
      }
      try {
        return await client.syncDocumentResult(
          `doc-${index}`,
          createDocumentSyncRequest(),
        );
      } finally {
        releases[index]?.();
      }
    });
    const results = await Promise.all(promises);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(batchSizes).toEqual([MAX_DOCUMENT_PULL_BATCH_ITEMS, 3]);
  },
);

testApiClient(
  "per-item failures preserve 402 payment-required org binding, 403 2FA code, 404 wipe code, and 409 stale hints",
  async () => {
    const paymentNotifications: Array<string | null> = [];
    const reportedMessages: string[] = [];
    const client = new ApiClient(apiBaseUrl);
    client.setOnPaymentRequired((orgId) => paymentNotifications.push(orgId));
    client.setOnError((msg) => reportedMessages.push(msg));

    server.use(
      http.post(`${apiBaseUrl}/documents/pulls/query`, () =>
        HttpResponse.json({
          results: [
            {
              documentId: "doc-paid-match",
              failure: {
                body: {
                  error: "Organization sync is not active",
                  organizationId: "org-expected",
                  reason: "billing_inactive",
                },
                status: 402,
              },
            },
            {
              documentId: "doc-paid-mismatch",
              failure: {
                body: {
                  error: "Organization sync is not active",
                  organizationId: "org-spoofed",
                  reason: "billing_inactive",
                },
                status: 402,
              },
            },
            {
              documentId: "doc-paid-unscoped",
              failure: {
                body: {
                  error: "Organization sync is not active",
                  organizationId: "org-unscoped",
                  reason: "billing_inactive",
                },
                status: 402,
              },
            },
            {
              documentId: "doc-2fa",
              failure: {
                body: {
                  code: "organization_two_factor_required",
                  error: "Two-factor authentication required",
                  organizationId: "org-expected",
                },
                status: 403,
              },
            },
            {
              documentId: "doc-deleted",
              failure: {
                body: {
                  code: "document_not_found",
                  error: "Document not found",
                },
                status: 404,
              },
            },
            {
              documentId: "doc-stale",
              failure: {
                body: {
                  code: "document_sync_state_stale",
                  error: "Document KEK targets are stale",
                },
                status: 409,
              },
            },
          ],
        }),
      ),
    );

    const [rMatch, rMismatch, rUnscoped, r2fa, rDeleted, rStale] =
      await Promise.all([
        client.syncDocumentResult(
          "doc-paid-match",
          createDocumentSyncRequest(),
          {
            expectedPaymentRequiredOrganizationId: "org-expected",
            reportErrors: false,
          },
        ),
        client.syncDocumentResult(
          "doc-paid-mismatch",
          createDocumentSyncRequest(),
          {
            expectedPaymentRequiredOrganizationId: "org-expected",
            reportErrors: false,
          },
        ),
        client.syncDocumentResult(
          "doc-paid-unscoped",
          createDocumentSyncRequest(),
          {
            reportErrors: false,
          },
        ),
        client.syncDocumentResult("doc-2fa", createDocumentSyncRequest(), {
          reportErrors: true,
        }),
        client.syncDocumentResult("doc-deleted", createDocumentSyncRequest(), {
          reportErrors: false,
        }),
        client.syncDocumentResult("doc-stale", createDocumentSyncRequest(), {
          reportErrors: false,
        }),
      ]);

    expect(paymentNotifications).toEqual(["org-expected"]);
    expect(reportedMessages).toHaveLength(1);
    expect(rMatch).toMatchObject({ ok: false, status: 402 });
    expect(rMismatch).toMatchObject({ ok: false, status: 402 });
    expect(rUnscoped).toMatchObject({ ok: false, status: 402 });
    expect(r2fa).toMatchObject({
      kind: "http",
      message:
        "POST /documents/doc-2fa/sync: 403 Forbidden: Two-factor authentication required",
      ok: false,
      status: 403,
      statusText: "Forbidden",
    });
    expect(rDeleted).toMatchObject({
      code: "document_not_found",
      ok: false,
      status: 404,
      statusText: "Not Found",
    });
    expect(rStale).toMatchObject({
      code: "document_sync_state_stale",
      message:
        "POST /documents/doc-stale/sync: 409 Conflict: Document KEK targets are stale",
      ok: false,
      status: 409,
      statusText: "Conflict",
    });
    expect(
      client.getRequestFailure({
        method: "POST",
        path: "/documents/doc-deleted/sync",
      }),
    ).toMatchObject({ code: "document_not_found", status: 404 });
  },
);

testApiClient(
  "rolling-deploy 404 on /documents/pulls/query falls back per entry to singular sync while 500 surfaces per-entry failure",
  async () => {
    const singleCalls: string[] = [];
    server.use(
      http.post(`${apiBaseUrl}/documents/pulls/query`, () =>
        HttpResponse.json({ error: "Not Found" }, { status: 404 }),
      ),
      http.post(`${apiBaseUrl}/documents/:documentId/sync`, ({ params }) => {
        const docId = String(Reflect.get(params, "documentId"));
        singleCalls.push(docId);
        return HttpResponse.json(syncResponseFor(docId));
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    const [a, b] = await Promise.all([
      client.syncDocumentResult("doc-a", createDocumentSyncRequest()),
      client.syncDocumentResult("doc-b", createDocumentSyncRequest()),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(singleCalls.sort()).toEqual(["doc-a", "doc-b"]);

    server.use(
      http.post(`${apiBaseUrl}/documents/pulls/query`, () =>
        HttpResponse.json({ error: "Internal Server Error" }, { status: 500 }),
      ),
    );
    const [e1, e2] = await Promise.all([
      client.syncDocumentResult("doc-1", createDocumentSyncRequest(), {
        reportErrors: false,
      }),
      client.syncDocumentResult("doc-2", createDocumentSyncRequest(), {
        reportErrors: false,
      }),
    ]);
    expect(e1).toMatchObject({
      ok: false,
      path: "/documents/doc-1/sync",
      status: 500,
    });
    if (!e1.ok) {
      expect(e1.message).not.toContain("/documents/pulls/query");
    }
    expect(e2).toMatchObject({
      ok: false,
      path: "/documents/doc-2/sync",
      status: 500,
    });
  },
);

testApiClient(
  "deferred batch items fall back singly with bounded concurrency while writes and custom options bypass batching",
  async () => {
    let inFlightSingle = 0;
    let peakSingle = 0;
    const singleIds: string[] = [];
    const batchCalls: string[][] = [];

    server.use(
      http.post(`${apiBaseUrl}/documents/pulls/query`, async ({ request }) => {
        const body = (await request.json()) as {
          items: Array<{ documentId: string }>;
        };
        batchCalls.push(body.items.map((i) => i.documentId));
        return HttpResponse.json({
          results: body.items.map((item, idx) =>
            idx === 0
              ? {
                  documentId: item.documentId,
                  sync: syncResponseFor(item.documentId),
                }
              : { deferred: true, documentId: item.documentId },
          ),
        });
      }),
      http.post(
        `${apiBaseUrl}/documents/:documentId/sync`,
        async ({ params }) => {
          const docId = String(Reflect.get(params, "documentId"));
          singleIds.push(docId);
          inFlightSingle += 1;
          peakSingle = Math.max(peakSingle, inFlightSingle);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlightSingle -= 1;
          return HttpResponse.json(syncResponseFor(docId));
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const deferredBatch = await Promise.all(
      Array.from({ length: 7 }, (_, idx) =>
        client.syncDocumentResult(`def-${idx}`, createDocumentSyncRequest()),
      ),
    );
    expect(deferredBatch.every((r) => r.ok)).toBe(true);
    expect(batchCalls).toHaveLength(1);
    expect(singleIds.sort()).toEqual([
      "def-1",
      "def-2",
      "def-3",
      "def-4",
      "def-5",
      "def-6",
    ]);
    expect(peakSingle).toBeLessThanOrEqual(4);

    // Requests with custom headers, signal, onSessionRenewed, or write fields bypass batching.
    batchCalls.length = 0;
    singleIds.length = 0;
    const controller = new AbortController();
    await Promise.all([
      client.syncDocumentResult("opt-headers", createDocumentSyncRequest(), {
        headers: { "X-Custom": "1" },
      }),
      client.syncDocumentResult("opt-signal", createDocumentSyncRequest(), {
        signal: controller.signal,
      }),
      client.syncDocumentResult("opt-renew", createDocumentSyncRequest(), {
        onSessionRenewed: () => undefined,
      }),
      client.syncDocumentResult("opt-retry", createDocumentSyncRequest(), {
        retryOnSessionExpired: false,
      }),
    ]);
    expect(batchCalls).toHaveLength(0);
    expect(singleIds.sort()).toEqual([
      "opt-headers",
      "opt-renew",
      "opt-retry",
      "opt-signal",
    ]);
  },
);

testApiClient(
  "holdDocumentPullBatchSlot coalesces staggered document writer-projection reads onto POST /documents/writer-projections/query",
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
      http.get(`${apiBaseUrl}/documents/:documentId/writer-projection`, () =>
        HttpResponse.json(
          { error: "unexpected singular GET" },
          { status: 500 },
        ),
      ),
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
  },
);
