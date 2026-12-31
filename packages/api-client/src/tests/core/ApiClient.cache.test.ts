import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  createBlobAttachmentBindRequest,
  createBlobAttachmentBindResponse,
  createBlobAttachmentDetachRequest,
  createBlobAttachmentSummary,
  createContainerMutationRequest,
  createContainerMutationResponse,
  createContainerWriterProjectionResponse,
  createDocumentLinkSetMutationRequest,
  createDocumentLinkSetMutationResponse,
  createDocumentSyncRequest,
  createDocumentSyncResponse,
  createDocumentWriterProjectionResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  createDeferred,
  recordedRoute,
  server,
  summarizeHttpCalls,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { projectionQueryRoute } from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";

const containerQueryCall = {
  body: JSON.stringify({ containerIds: ["container-1"] }),
  input: `${apiBaseUrl}/containers/writer-projections/query`,
  method: "POST",
};

const documentQueryCall = {
  body: JSON.stringify({ documentIds: ["document-1"] }),
  input: `${apiBaseUrl}/documents/writer-projections/query`,
  method: "POST",
};

const documentSyncCall = {
  body: JSON.stringify(createDocumentSyncRequest()),
  input: `${apiBaseUrl}/documents/document-1/sync`,
  method: "POST",
};

function staleKekTargets() {
  return HttpResponse.json(
    { error: "Document KEK targets are stale" },
    { status: 409, statusText: "Conflict" },
  );
}

async function expectContainerProjection(client: ApiClient) {
  await expect(
    client.getContainerWriterProjection("container-1"),
  ).resolves.toEqual(createContainerWriterProjectionResponse());
}

async function expectDocumentProjection(client: ApiClient) {
  await expect(
    client.getDocumentWriterProjection("document-1"),
  ).resolves.toEqual(createDocumentWriterProjectionResponse());
}

testApiClient(
  "caches writer projection requests and invalidates on mutations",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      projectionQueryRoute(
        "container",
        calls,
        createContainerWriterProjectionResponse(),
      ),
      projectionQueryRoute(
        "document",
        calls,
        createDocumentWriterProjectionResponse(),
      ),
      recordedRoute("post", "/containers/:containerId/share", calls, () =>
        HttpResponse.json(createContainerMutationResponse()),
      ),
      recordedRoute("post", "/documents/:documentId/link", calls, () =>
        HttpResponse.json(createDocumentLinkSetMutationResponse()),
      ),
    );

    const client = new ApiClient(apiBaseUrl);

    await expectContainerProjection(client);
    await expectContainerProjection(client);
    await expectDocumentProjection(client);
    await expectDocumentProjection(client);

    await expect(
      client.shareContainer("container-1", createContainerMutationRequest()),
    ).resolves.not.toBeNull();
    await expectContainerProjection(client);
    await expectDocumentProjection(client);

    await expect(
      client.linkDocument("document-1", createDocumentLinkSetMutationRequest()),
    ).resolves.not.toBeNull();
    await expectDocumentProjection(client);

    expect(summarizeHttpCalls(calls)).toEqual([
      containerQueryCall,
      documentQueryCall,
      {
        body: JSON.stringify(createContainerMutationRequest()),
        input: `${apiBaseUrl}/containers/container-1/share`,
        method: "POST",
      },
      containerQueryCall,
      documentQueryCall,
      {
        body: JSON.stringify(createDocumentLinkSetMutationRequest()),
        input: `${apiBaseUrl}/documents/document-1/link`,
        method: "POST",
      },
      documentQueryCall,
    ]);
  },
);

testApiClient(
  "keeps document writer projections across matching syncs and clears on sync failure",
  async () => {
    const calls: CapturedHttpCall[] = [];
    let failSync = false;
    server.use(
      projectionQueryRoute(
        "document",
        calls,
        createDocumentWriterProjectionResponse(),
      ),
      recordedRoute("post", "/documents/:documentId/sync", calls, () =>
        failSync
          ? staleKekTargets()
          : HttpResponse.json(createDocumentSyncResponse()),
      ),
    );

    const client = new ApiClient(apiBaseUrl);

    await expectDocumentProjection(client);
    await expect(
      client.syncDocumentResult("document-1", createDocumentSyncRequest(), {
        reportErrors: false,
      }),
    ).resolves.toMatchObject({ ok: true });
    await expectDocumentProjection(client);

    failSync = true;
    await expect(
      client.syncDocumentResult("document-1", createDocumentSyncRequest(), {
        reportErrors: false,
      }),
    ).resolves.toMatchObject({ ok: false, status: 409 });
    await expectDocumentProjection(client);

    expect(summarizeHttpCalls(calls)).toEqual([
      documentQueryCall,
      documentSyncCall,
      documentSyncCall,
      documentQueryCall,
    ]);
  },
);

testApiClient(
  "updates cached document attachment lists after attachment mutations",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const attachmentBinding = createBlobAttachmentBindResponse();
    server.use(
      recordedRoute("get", "/documents/:documentId/attachments", calls, () =>
        HttpResponse.json({ attachments: [] }),
      ),
      recordedRoute("post", "/blobs/:blobId/attachment-bindings", calls, () =>
        HttpResponse.json(attachmentBinding),
      ),
      recordedRoute(
        "post",
        "/blobs/:blobId/attachment-bindings/:bindingId/detach",
        calls,
        ({ bindingId, blobId }) =>
          HttpResponse.json({
            bindingId: String(bindingId),
            blobId: String(blobId),
            documentId: "document-1",
            slotId: "slot-a",
          }),
      ),
    );

    const client = new ApiClient(apiBaseUrl);

    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      { attachments: [] },
    );
    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      { attachments: [] },
    );
    await expect(
      client.bindBlobAttachment("blob-1", createBlobAttachmentBindRequest()),
    ).resolves.toEqual(attachmentBinding);
    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      { attachments: [createBlobAttachmentSummary()] },
    );
    await expect(
      client.detachBlobAttachment(
        "blob-1",
        "binding-1",
        createBlobAttachmentDetachRequest(),
      ),
    ).resolves.not.toBeNull();
    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      { attachments: [] },
    );

    expect(summarizeHttpCalls(calls)).toEqual([
      {
        body: null,
        input: `${apiBaseUrl}/documents/document-1/attachments`,
        method: "GET",
      },
      {
        body: JSON.stringify(createBlobAttachmentBindRequest()),
        input: `${apiBaseUrl}/blobs/blob-1/attachment-bindings`,
        method: "POST",
      },
      {
        body: JSON.stringify(createBlobAttachmentDetachRequest()),
        input: `${apiBaseUrl}/blobs/blob-1/attachment-bindings/binding-1/detach`,
        method: "POST",
      },
    ]);
  },
);

testApiClient(
  "keeps writer projection requests started during failed syncs",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const syncStarted = createDeferred<void>();
    const finishSync = createDeferred<void>();
    server.use(
      projectionQueryRoute(
        "document",
        calls,
        createDocumentWriterProjectionResponse(),
      ),
      recordedRoute("post", "/documents/:documentId/sync", calls, async () => {
        syncStarted.resolve();
        await finishSync.promise;
        return staleKekTargets();
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    const syncResult = client.syncDocumentResult(
      "document-1",
      createDocumentSyncRequest(),
      { reportErrors: false },
    );
    await syncStarted.promise;

    await expectDocumentProjection(client);

    finishSync.resolve();
    await expect(syncResult).resolves.toMatchObject({ ok: false, status: 409 });
    await expectDocumentProjection(client);

    expect(summarizeHttpCalls(calls)).toEqual([
      documentSyncCall,
      documentQueryCall,
    ]);
  },
);

testApiClient(
  "refetches a binding that may have committed after its writer scope retired",
  async () => {
    let current = true;
    let reads = 0;
    let committed = false;
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    server.use(
      http.get(`${apiBaseUrl}/documents/:documentId/attachments`, () => {
        reads++;
        return HttpResponse.json({
          attachments: committed ? [createBlobAttachmentSummary()] : [],
        });
      }),
      http.post(`${apiBaseUrl}/blobs/:blobId/attachment-bindings`, async () => {
        current = false;
        entered.resolve();
        await finish.promise;
        committed = true;
        return HttpResponse.json(createBlobAttachmentBindResponse());
      }),
    );
    const client = new ApiClient(apiBaseUrl);
    expect(await client.listDocumentAttachments("document-1")).toEqual({
      attachments: [],
    });
    const binding = client.bindBlobAttachment(
      "blob-1",
      {
        ...createBlobAttachmentBindRequest(),
        body: { documentId: "document-1" },
      },
      {
        stillCurrent: () => current,
      },
    );
    await entered.promise;
    expect(
      await client.listDocumentAttachments("document-1", { refresh: true }),
    ).toEqual({ attachments: [] });
    finish.resolve();
    expect(await binding).toBeNull();
    expect(await client.listDocumentAttachments("document-1")).toEqual({
      attachments: [createBlobAttachmentSummary()],
    });
    expect(reads).toBe(3);
  },
);

testApiClient(
  "strips stale transparencyProof when bind or detach patches the cached attachment list",
  async () => {
    const initialSummary = createBlobAttachmentSummary();
    const checkpoint = {
      c2spNoteSignature: null,
      issuedAt: "2026-12-29T00:00:00.000Z",
      logId: "tearleads.test/v1",
      logKeyFingerprint: "c".repeat(64),
      logRoot: "a".repeat(64),
      mapRoot: null,
      signature: "sig",
      treeSize: 1,
      version: 1 as const,
      witnessCosignatures: [],
    };
    const staleProof = {
      logs: [
        {
          clientConsistencyProof: [],
          clientWitnessConsistencyProof: [],
          currentCheckpoint: checkpoint,
          inclusions: [],
          logId: "tearleads.test/v1",
          witnessConsistencyProof: [],
          witnessedCheckpoint: checkpoint,
        },
      ],
    };
    const bindRequest = createBlobAttachmentBindRequest();
    const bindResponse = createBlobAttachmentBindResponse();
    server.use(
      http.get(`${apiBaseUrl}/documents/:documentId/attachments`, () =>
        HttpResponse.json({
          attachments: [initialSummary],
          transparencyProof: staleProof,
        }),
      ),
      http.post(`${apiBaseUrl}/blobs/:blobId/attachment-bindings`, () =>
        HttpResponse.json(bindResponse),
      ),
      http.post(
        `${apiBaseUrl}/blobs/:blobId/attachment-bindings/:bindingId/detach`,
        () =>
          HttpResponse.json({
            bindingId: bindResponse.bindingId,
            blobId: bindResponse.blobId,
            documentId: bindResponse.documentId,
            slotId: bindResponse.slotId,
          }),
      ),
    );
    const client = new ApiClient(apiBaseUrl);
    const initial = await client.listDocumentAttachments("document-1");
    expect(initial?.transparencyProof).toEqual(staleProof);

    await client.bindBlobAttachment("blob-1", bindRequest);
    const afterBind = await client.listDocumentAttachments("document-1");
    expect(afterBind?.transparencyProof).toBeUndefined();
    expect(afterBind?.attachments).toHaveLength(1);

    // Re-populate with stale proof and verify detach also strips it.
    const refreshed = await client.listDocumentAttachments("document-1", {
      refresh: true,
    });
    expect(refreshed?.transparencyProof).toEqual(staleProof);
    await client.detachBlobAttachment(
      "blob-1",
      bindResponse.bindingId,
      createBlobAttachmentDetachRequest(),
    );
    const afterDetach = await client.listDocumentAttachments("document-1");
    expect(afterDetach?.transparencyProof).toBeUndefined();
  },
);
