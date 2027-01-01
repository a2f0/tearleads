import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type LocalS3Server, startLocalS3Server } from "./localS3Server";

let activeServer: LocalS3Server | undefined;

afterEach(() => {
  activeServer?.stop();
  activeServer = undefined;
});

function md5Base64(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

async function initMultipartUpload(endpoint: string, key: string) {
  const init = await fetch(`${endpoint}/local/${key}?uploads`, {
    method: "POST",
  });
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/u.exec(
    await init.text(),
  )?.[1];
  if (!uploadId) throw new Error("Expected UploadId");
  return { init, uploadId };
}

function putMultipartPart(input: {
  readonly body: Uint8Array<ArrayBuffer>;
  readonly endpoint: string;
  readonly headers?: Record<string, string>;
  readonly key: string;
  readonly partNumber?: number;
  readonly querySuffix?: string;
  readonly uploadId: string;
}) {
  const partNumber = input.partNumber ?? 1;
  const suffix = input.querySuffix ?? "";
  return fetch(
    `${input.endpoint}/local/${input.key}?uploadId=${input.uploadId}&partNumber=${partNumber}${suffix}`,
    {
      method: "PUT",
      headers: {
        "Content-MD5": md5Base64(input.body),
        ...input.headers,
      },
      body: input.body,
    },
  );
}

test("answers local dev CORS preflights, omits foreign origins, and exposes ETag", async () => {
  const server = startLocalS3Server();
  activeServer = server;

  const preflight = await fetch(`${server.endpoint}/local/org/blob-1`, {
    method: "OPTIONS",
    headers: {
      "Access-Control-Request-Headers": "content-type, content-md5",
      "Access-Control-Request-Method": "PUT",
      Origin: "http://127.0.0.1:3100",
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(
    "http://127.0.0.1:3100",
  );
  expect(preflight.headers.get("access-control-allow-headers")).toContain(
    "content-md5",
  );
  expect(preflight.headers.get("access-control-expose-headers")).toContain(
    "ETag",
  );

  const foreignPreflight = await fetch(`${server.endpoint}/local/org/blob-1`, {
    method: "OPTIONS",
    headers: {
      "Access-Control-Request-Method": "PUT",
      Origin: "https://untrusted.example",
    },
  });
  expect(foreignPreflight.status).toBe(204);
  expect(
    foreignPreflight.headers.get("access-control-allow-origin"),
  ).toBeNull();

  const { init, uploadId } = await initMultipartUpload(
    server.endpoint,
    "org/blob-1",
  );
  expect(init.status).toBe(200);

  const payload = new TextEncoder().encode("browser-part-bytes");
  const put = await putMultipartPart({
    body: payload,
    endpoint: server.endpoint,
    headers: {
      "Content-Type": "application/octet-stream",
      Origin: "http://10.0.2.2:3100",
    },
    key: "org/blob-1",
    uploadId,
  });
  expect(put.status).toBe(200);
  expect(put.headers.get("access-control-allow-origin")).toBe(
    "http://10.0.2.2:3100",
  );
  expect(put.headers.get("access-control-expose-headers")).toContain("ETag");
  expect(put.headers.get("etag")).toBeTruthy();
  // Request recording is opt-in so long-running dev servers do not grow unboundedly.
  expect(server.requests()).toEqual([]);
});

test("rejects expired presigned URLs, bad MD5, mismatched keys, missing/wrong ETags, and malformed URIs", async () => {
  const server = startLocalS3Server({ recordRequests: true });
  activeServer = server;

  const malformed = await fetch(`${server.endpoint}/local/%E0%A4%A`);
  expect(malformed.status).toBe(400);
  expect(await malformed.text()).toContain("<Code>InvalidURI</Code>");

  const { uploadId } = await initMultipartUpload(server.endpoint, "org/key-a");
  const payload = new TextEncoder().encode("part-bytes");
  const putKeyA = (
    options: Omit<
      Parameters<typeof putMultipartPart>[0],
      "body" | "endpoint" | "key" | "uploadId"
    > & { readonly key?: string } = {},
  ) =>
    putMultipartPart({
      body: payload,
      endpoint: server.endpoint,
      key: options.key ?? "org/key-a",
      uploadId,
      ...options,
    });

  const expired = await putKeyA({
    querySuffix: "&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60",
  });
  expect(expired.status).toBe(403);

  const wrongKey = await putKeyA({ key: "org/key-b" });
  expect(wrongKey.status).toBe(404);

  const badMd5 = await putKeyA({
    headers: { "Content-MD5": "AAAAAAAAAAAAAAAAAAAAAA==" },
  });
  expect(badMd5.status).toBe(400);

  const unsupportedChecksum = await putKeyA({
    headers: { "x-amz-checksum-sha256": "abc" },
  });
  expect(unsupportedChecksum.status).toBe(501);
  expect(await unsupportedChecksum.text()).toContain(
    "<Code>NotImplemented</Code>",
  );

  const unsupportedAlgorithm = await putKeyA({
    headers: { "x-amz-sdk-checksum-algorithm": "CRC32" },
  });
  expect(unsupportedAlgorithm.status).toBe(501);

  const invalidPartNumber = await putKeyA({ partNumber: 0 });
  expect(invalidPartNumber.status).toBe(400);
  expect(await invalidPartNumber.text()).toContain(
    "<Code>InvalidArgument</Code>",
  );

  const put = await putKeyA();
  expect(put.status).toBe(200);

  const completeKeyA = (partXml: string) =>
    fetch(`${server.endpoint}/local/org/key-a?uploadId=${uploadId}`, {
      method: "POST",
      body: `<CompleteMultipartUpload>${partXml}</CompleteMultipartUpload>`,
    });

  const missingEtagComplete = await completeKeyA(
    "<Part><PartNumber>1</PartNumber></Part>",
  );
  expect(missingEtagComplete.status).toBe(400);

  const wrongEtagComplete = await completeKeyA(
    `<Part><PartNumber>1</PartNumber><ETag>"wrong"</ETag></Part>`,
  );
  expect(wrongEtagComplete.status).toBe(400);
  expect(server.requests().length).toBeGreaterThan(0);
});
