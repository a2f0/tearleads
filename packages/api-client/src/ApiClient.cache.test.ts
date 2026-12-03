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
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import {
  encodeSingleContainerProjectionBatch,
  encodeSingleDocumentProjectionBatch,
} from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";

testApiClient(
  "caches writer projection requests and invalidates on mutations",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(
            encodeSingleContainerProjectionBatch(
              createContainerWriterProjectionResponse(),
            ),
          );
        },
      ),
      http.post(
        `${apiBaseUrl}/documents/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(
            encodeSingleDocumentProjectionBatch(
              createDocumentWriterProjectionResponse(),
            ),
          );
        },
      ),
      http.post(
        `${apiBaseUrl}/containers/:containerId/share`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(createContainerMutationResponse());
        },
      ),
      http.post(
        `${apiBaseUrl}/documents/:documentId/link`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(createDocumentLinkSetMutationResponse());
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);

    await expect(
      client.getContainerWriterProjection("container-1"),
    ).resolves.toEqual(createContainerWriterProjectionResponse());
    await expect(
      client.getContainerWriterProjection("container-1"),
    ).resolves.toEqual(createContainerWriterProjectionResponse());
    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());
    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());

    await expect(
      client.shareContainer("container-1", createContainerMutationRequest()),
    ).resolves.not.toBeNull();
    await expect(
      client.getContainerWriterProjection("container-1"),
    ).resolves.toEqual(createContainerWriterProjectionResponse());
    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());

    await expect(
      client.linkDocument("document-1", createDocumentLinkSetMutationRequest()),
    ).resolves.not.toBeNull();
    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());

    expect(
      calls.map((call) => ({
        body: call.body,
        input: call.url,
        method: call.method,
      })),
    ).toEqual([
      {
        body: JSON.stringify({ containerIds: ["container-1"] }),
        input: `${apiBaseUrl}/containers/writer-projections/query`,
        method: "POST",
      },
      {
        body: JSON.stringify({ documentIds: ["document-1"] }),
        input: `${apiBaseUrl}/documents/writer-projections/query`,
        method: "POST",
      },
      {
        body: JSON.stringify(createContainerMutationRequest()),
        input: `${apiBaseUrl}/containers/container-1/share`,
        method: "POST",
      },
      {
        body: JSON.stringify({ containerIds: ["container-1"] }),
        input: `${apiBaseUrl}/containers/writer-projections/query`,
        method: "POST",
      },
      {
        body: JSON.stringify({ documentIds: ["document-1"] }),
        input: `${apiBaseUrl}/documents/writer-projections/query`,
        method: "POST",
      },
      {
        body: JSON.stringify(createDocumentLinkSetMutationRequest()),
        input: `${apiBaseUrl}/documents/document-1/link`,
        method: "POST",
      },
      {
        body: JSON.stringify({ documentIds: ["document-1"] }),
        input: `${apiBaseUrl}/documents/writer-projections/query`,
        method: "POST",
      },
    ]);
  },
);

testApiClient(
  "keeps document writer projections across matching syncs and clears on sync failure",
  async () => {
    const calls: CapturedHttpCall[] = [];
    let failSync = false;
    server.use(
      http.post(
        `${apiBaseUrl}/documents/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(
            encodeSingleDocumentProjectionBatch(
              createDocumentWriterProjectionResponse(),
            ),
          );
        },
      ),
      http.post(
        `${apiBaseUrl}/documents/:documentId/sync`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          if (failSync) {
            return HttpResponse.json(
              { error: "Document KEK targets are stale" },
              { status: 409, statusText: "Conflict" },
            );
          }
          return HttpResponse.json(createDocumentSyncResponse());
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);

    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());
    await expect(
      client.syncDocumentResult("document-1", createDocumentSyncRequest(), {
        reportErrors: false,
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());

    failSync = true;
    await expect(
      client.syncDocumentResult("document-1", createDocumentSyncRequest(), {
        reportErrors: false,
      }),
    ).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());

    expect(
      calls.map((call) => ({
        body: call.body,
        input: call.url,
        method: call.method,
      })),
    ).toEqual([
      {
        body: JSON.stringify({ documentIds: ["document-1"] }),
        input: `${apiBaseUrl}/documents/writer-projections/query`,
        method: "POST",
      },
      {
        body: JSON.stringify(createDocumentSyncRequest()),
        input: `${apiBaseUrl}/documents/document-1/sync`,
        method: "POST",
      },
      {
        body: JSON.stringify(createDocumentSyncRequest()),
        input: `${apiBaseUrl}/documents/document-1/sync`,
        method: "POST",
      },
      {
        body: JSON.stringify({ documentIds: ["document-1"] }),
        input: `${apiBaseUrl}/documents/writer-projections/query`,
        method: "POST",
      },
    ]);
  },
);

testApiClient(
  "updates cached document attachment lists after attachment mutations",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const attachmentBinding = createBlobAttachmentBindResponse();
    server.use(
      http.get(
        `${apiBaseUrl}/documents/:documentId/attachments`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json([]);
        },
      ),
      http.post(
        `${apiBaseUrl}/blobs/:blobId/attachment-bindings`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(attachmentBinding);
        },
      ),
      http.post(
        `${apiBaseUrl}/blobs/:blobId/attachment-bindings/:bindingId/detach`,
        async ({ params, request }) => {
          calls.push(await captureHttpCall(request));
          const { bindingId, blobId } = params;
          return HttpResponse.json({
            bindingId: String(bindingId),
            blobId: String(blobId),
            documentId: "document-1",
            slotId: "slot-a",
          });
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);

    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      [],
    );
    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      [],
    );
    await expect(
      client.bindBlobAttachment("blob-1", createBlobAttachmentBindRequest()),
    ).resolves.toEqual(attachmentBinding);
    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      [createBlobAttachmentSummary()],
    );
    await expect(
      client.detachBlobAttachment(
        "blob-1",
        "binding-1",
        createBlobAttachmentDetachRequest(),
      ),
    ).resolves.not.toBeNull();
    await expect(client.listDocumentAttachments("document-1")).resolves.toEqual(
      [],
    );

    expect(
      calls.map((call) => ({
        body: call.body,
        input: call.url,
        method: call.method,
      })),
    ).toEqual([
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
      http.post(
        `${apiBaseUrl}/documents/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(
            encodeSingleDocumentProjectionBatch(
              createDocumentWriterProjectionResponse(),
            ),
          );
        },
      ),
      http.post(
        `${apiBaseUrl}/documents/:documentId/sync`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          syncStarted.resolve();
          await finishSync.promise;
          return HttpResponse.json(
            { error: "Document KEK targets are stale" },
            { status: 409, statusText: "Conflict" },
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const syncResult = client.syncDocumentResult(
      "document-1",
      createDocumentSyncRequest(),
      { reportErrors: false },
    );
    await syncStarted.promise;

    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());

    finishSync.resolve();
    await expect(syncResult).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(
      client.getDocumentWriterProjection("document-1"),
    ).resolves.toEqual(createDocumentWriterProjectionResponse());

    expect(
      calls.map((call) => ({
        body: call.body,
        input: call.url,
        method: call.method,
      })),
    ).toEqual([
      {
        body: JSON.stringify(createDocumentSyncRequest()),
        input: `${apiBaseUrl}/documents/document-1/sync`,
        method: "POST",
      },
      {
        body: JSON.stringify({ documentIds: ["document-1"] }),
        input: `${apiBaseUrl}/documents/writer-projections/query`,
        method: "POST",
      },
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
        return HttpResponse.json(
          committed ? [createBlobAttachmentSummary()] : [],
        );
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
    expect(await client.listDocumentAttachments("document-1")).toEqual([]);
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
    ).toEqual([]);
    finish.resolve();
    expect(await binding).toBeNull();
    expect(await client.listDocumentAttachments("document-1")).toEqual([
      createBlobAttachmentSummary(),
    ]);
    expect(reads).toBe(3);
  },
);
