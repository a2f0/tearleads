import { expect } from "bun:test";
import { blobWireHeaderNames } from "@tearleads/validators/operation";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { ApiClient } from "./ApiClient";

const documentId = "11111111-1111-4111-8111-111111111111";
const blobId = "22222222-2222-4222-8222-222222222222";
const listPath = `${apiBaseUrl}/documents/${documentId}/attachments/recoverable`;
const downloadPath = `${apiBaseUrl}/documents/${documentId}/attachments/recoverable/${blobId}/download`;
const bytesPath = `${apiBaseUrl}/documents/${documentId}/attachments/recoverable/${blobId}/bytes`;
const storageUrl = "https://storage.test/recoverable-object?signature=secret";
const sha256 = "a".repeat(64);

testApiClient(
  "getRecoverableDocumentAttachmentBytes downloads from a signed URL without credentials",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("session-secret");
    server.use(
      http.get(downloadPath, ({ request }) => {
        expect(request.headers.get("Authorization")).toBe(
          "Bearer session-secret",
        );
        return HttpResponse.json({
          blobId,
          byteLength: 9,
          sha256,
          source: {
            expiresAt: "2026-01-01T00:00:00.000Z",
            kind: "signed-url",
            url: storageUrl,
          },
        });
      }),
      http.get("https://storage.test/recoverable-object", ({ request }) => {
        expect(request.headers.get("Authorization")).toBeNull();
        expect(request.headers.get("Cookie")).toBeNull();
        return HttpResponse.text("recovered");
      }),
    );

    const blob = await client.getRecoverableDocumentAttachmentBytes(
      documentId,
      blobId,
    );
    expect(blob).toMatchObject({ blobId, byteLength: 9, sha256 });
    await expect(new Response(blob?.encryptedBytes).text()).resolves.toBe(
      "recovered",
    );
  },
);

testApiClient(
  "getRecoverableDocumentAttachmentBytes falls back to the API bytes route when storage fails",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("session-secret");
    server.use(
      http.get(downloadPath, () =>
        HttpResponse.json({
          blobId,
          byteLength: 8,
          sha256,
          source: {
            expiresAt: "2026-01-01T00:00:00.000Z",
            kind: "signed-url",
            url: storageUrl,
          },
        }),
      ),
      http.get(
        "https://storage.test/recoverable-object",
        () => new HttpResponse(null, { status: 500 }),
      ),
      http.get(bytesPath, ({ request }) => {
        expect(request.headers.get("Authorization")).toBe(
          "Bearer session-secret",
        );
        return new HttpResponse("fallback", {
          headers: {
            "Content-Length": "8",
            "Content-Type": "application/octet-stream",
            [blobWireHeaderNames.blobByteLength]: "8",
            [blobWireHeaderNames.blobId]: blobId,
            [blobWireHeaderNames.blobSha256]: sha256,
          },
          status: 200,
        });
      }),
    );

    const blob = await client.getRecoverableDocumentAttachmentBytes(
      documentId,
      blobId,
    );
    expect(blob).toMatchObject({ blobId, byteLength: 8, sha256 });
    await expect(new Response(blob?.encryptedBytes).text()).resolves.toBe(
      "fallback",
    );
  },
);

testApiClient(
  "listRecoverableDocumentAttachments returns [] on empty 200 and null on 403",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("session-secret");
    server.use(http.get(listPath, () => HttpResponse.json([])));
    expect(await client.listRecoverableDocumentAttachments(documentId)).toEqual(
      [],
    );

    server.use(
      http.get(listPath, () =>
        HttpResponse.json({ error: "Forbidden" }, { status: 403 }),
      ),
    );
    expect(
      await client.listRecoverableDocumentAttachments(documentId, {
        reportErrors: false,
      }),
    ).toBeNull();
  },
);
