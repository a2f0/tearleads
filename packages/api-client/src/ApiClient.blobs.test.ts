import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { MultipartBlobPartUploadRequestSchema } from "@tearleads/validators/operation";
import {
  MULTIPART_BLOB_STAGE_ERROR_CODES,
  SESSION_ERROR_CODES,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { createBlobAttachmentBindRequest } from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { ApiClient } from "./ApiClient";
import { describeMultipartBlobPart } from "./routes/blobs/multipartUpload";

const stageId = "11111111-1111-4111-8111-111111111111";
const storageUrl = "https://storage.test/part-upload";
const futureExpiry = () => new Date(Date.now() + 120_000).toISOString();

function signedPartSource(url = storageUrl) {
  return { kind: "signed-url" as const, url, expiresAt: futureExpiry() };
}

function useSignedPartUpload(calls?: CapturedHttpCall[]) {
  server.use(
    http.post<{ stageId: string; partNumber: string }>(
      `${apiBaseUrl}/blobs/stages/multipart/:stageId/parts/:partNumber/upload`,
      async ({ request, params }) => {
        calls?.push(await captureHttpCall(request));
        return HttpResponse.json({
          ...MultipartBlobPartUploadRequestSchema.parse(await request.json()),
          stageId: params.stageId,
          partNumber: Number(params.partNumber),
          source: signedPartSource(),
        });
      },
    ),
    http.put(storageUrl, async ({ request }) => {
      calls?.push(await captureHttpCall(request));
      return new HttpResponse(null, {
        status: 200,
        headers: { ETag: "etag-1" },
      });
    }),
  );
}

testApiClient("uses blob multipart stage route namespace", async () => {
  const encryptedPartBytes = new TextEncoder().encode("part-2");
  const firstPart = describeMultipartBlobPart(1, encryptedPartBytes);
  const calls: CapturedHttpCall[] = [];
  server.use(
    http.all(`${apiBaseUrl}/*`, async ({ request }) => {
      calls.push(await captureHttpCall(request));

      if (request.method === "GET") {
        return HttpResponse.json({
          byteLength: 12,
          completed: false,
          organizationId: "organization-1",
          expiresAt: "2026-05-18T12:00:00.000Z",
          sha256: "sha256-1",
          stageId,
          uploadId: "upload-1",
          uploadedParts: [{ byteLength: 6, etag: "etag-1", partNumber: 1 }],
        });
      }
      return HttpResponse.json({
        byteLength: 12,
        organizationId: "organization-1",
        expiresAt: "2026-05-18T12:00:00.000Z",
        partUploads: [{ ...firstPart, source: signedPartSource() }],
        sha256: "sha256-1",
        stageId,
        uploadId: "upload-1",
        uploadedParts: [],
      });
    }),
  );

  useSignedPartUpload(calls);
  const client = new ApiClient(apiBaseUrl);
  const initiateRequest = {
    organizationId: "organization-1",
    byteLength: 12,
    firstParts: [firstPart],
    sha256: "sha256-1",
  };
  const encryptedPartBlob = new Blob([encryptedPartBytes]);
  const partBytesRequest = {
    byteLength: encryptedPartBytes.byteLength,
    encryptedBytes: encryptedPartBlob,
    sha256: "2bb41b3bc344d2a5c1f31d662d86d78d7e98198b1eef7be3209d4f85da4ef14d",
    uploadId: "upload-1",
  };

  expect(
    await client.initiateMultipartBlobStage(initiateRequest),
  ).not.toBeNull();
  expect(await client.getMultipartBlobStage(stageId)).not.toBeNull();
  expect(
    await client.uploadMultipartBlobPartBytes(stageId, 1, partBytesRequest),
  ).not.toBeNull();
  // A source the initiation issued is used without an authorization request.
  expect(
    await client.uploadMultipartBlobPartBytes(stageId, 1, {
      ...partBytesRequest,
      source: signedPartSource(),
    }),
  ).not.toBeNull();

  expect(
    calls.map((call) => ({
      body: call.body,
      input: call.url,
      method: call.method,
    })),
  ).toEqual([
    {
      body: JSON.stringify(initiateRequest),
      input: `${apiBaseUrl}/blobs/stages/multipart`,
      method: "POST",
    },
    {
      body: null,
      input: `${apiBaseUrl}/blobs/stages/multipart/${stageId}`,
      method: "GET",
    },
    {
      body: JSON.stringify({
        byteLength: encryptedPartBytes.byteLength,
        contentMd5: createHash("md5")
          .update(encryptedPartBytes)
          .digest("base64"),
        uploadId: "upload-1",
      }),
      input: `${apiBaseUrl}/blobs/stages/multipart/${stageId}/parts/1/upload`,
      method: "POST",
    },
    {
      body: "part-2",
      input: storageUrl,
      method: "PUT",
    },
    {
      body: "part-2",
      input: storageUrl,
      method: "PUT",
    },
  ]);
  expect(calls[3]?.contentType).toBe("application/octet-stream");
});

testApiClient("retains coded multipart stage lookup failures", async () => {
  server.use(
    http.get(`${apiBaseUrl}/blobs/stages/multipart/${stageId}`, () =>
      HttpResponse.json(
        {
          code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
          error: "Blob stage not found",
        },
        { status: 404, statusText: "Not Found" },
      ),
    ),
  );

  useSignedPartUpload();
  const client = new ApiClient(apiBaseUrl);

  await expect(client.getMultipartBlobStage(stageId)).resolves.toBeNull();
  expect(
    client.getRequestFailure({
      method: "GET",
      path: `/blobs/stages/multipart/${stageId}`,
    }),
  ).toMatchObject({
    code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
    kind: "http",
    status: 404,
  });
});

testApiClient(
  "retains the latest multipart request failure detail",
  async () => {
    server.use(
      http.post(
        `${apiBaseUrl}/blobs/stages/multipart/${stageId}/parts/2/upload`,
        () =>
          HttpResponse.json(
            { error: "Blob multipart stage is complete" },
            { status: 409, statusText: "Conflict" },
          ),
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const encryptedPartBytes = new TextEncoder().encode("part-2");

    await expect(
      client.uploadMultipartBlobPartBytes(stageId, 2, {
        byteLength: encryptedPartBytes.byteLength,
        encryptedBytes: encryptedPartBytes,
        sha256:
          "2bb41b3bc344d2a5c1f31d662d86d78d7e98198b1eef7be3209d4f85da4ef14d",
        uploadId: "upload-1",
      }),
    ).resolves.toBeNull();
    expect(
      client.getRequestFailure({
        method: "POST",
        path: `/blobs/stages/multipart/${stageId}/parts/2/upload`,
      })?.message,
    ).toBe(
      `POST /blobs/stages/multipart/${stageId}/parts/2/upload: 409 Conflict: Blob multipart stage is complete`,
    );
  },
);

for (const step of ["initiate", "part", "bind"] as const) {
  testApiClient(
    `a retired upload cannot replay its ${step} request after renewal`,
    async () => {
      const client = new ApiClient(apiBaseUrl);
      client.setAuthToken("original");
      let current = true;
      let attempts = 0;
      client.setOnSessionExpired(() => {
        client.setAuthToken("renewed");
        current = false;
        return true;
      });
      server.use(
        http.all(`${apiBaseUrl}/*`, () => {
          attempts++;
          return HttpResponse.json(
            { error: "Expired", code: SESSION_ERROR_CODES.refreshRequired },
            { status: 401 },
          );
        }),
      );
      const options = { stillCurrent: () => current, reportErrors: false };
      const bytes = new Uint8Array([1]);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const send = {
        initiate: () =>
          client.initiateMultipartBlobStage(
            { organizationId: "org", byteLength: 1, sha256, firstParts: [] },
            options,
          ),
        part: () =>
          client.uploadMultipartBlobPartBytes(
            stageId,
            1,
            {
              byteLength: 1,
              sha256,
              encryptedBytes: bytes,
              uploadId: "upload",
            },
            options,
          ),
        bind: () =>
          client.bindBlobAttachment(
            "blob-1",
            createBlobAttachmentBindRequest(),
            options,
          ),
      };
      expect(await send[step]()).toBeNull();
      expect(current).toBe(false);
      expect(attempts).toBe(1);
    },
  );
}
