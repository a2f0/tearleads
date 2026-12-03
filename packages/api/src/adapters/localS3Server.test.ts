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

test("answers browser CORS preflights and exposes ETag on part uploads", async () => {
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
  expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  expect(preflight.headers.get("access-control-allow-headers")).toContain(
    "content-md5",
  );
  expect(preflight.headers.get("access-control-expose-headers")).toContain(
    "ETag",
  );

  const init = await fetch(`${server.endpoint}/local/org/blob-1?uploads`, {
    method: "POST",
  });
  expect(init.status).toBe(200);
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/u.exec(
    await init.text(),
  )?.[1];
  if (!uploadId) throw new Error("Expected UploadId");

  const payload = new TextEncoder().encode("browser-part-bytes");
  const put = await fetch(
    `${server.endpoint}/local/org/blob-1?uploadId=${uploadId}&partNumber=1`,
    {
      method: "PUT",
      headers: {
        "Content-MD5": md5Base64(payload),
        "Content-Type": "application/octet-stream",
      },
      body: payload,
    },
  );
  expect(put.status).toBe(200);
  expect(put.headers.get("access-control-allow-origin")).toBe("*");
  expect(put.headers.get("access-control-expose-headers")).toContain("ETag");
  expect(put.headers.get("etag")).toBeTruthy();
});

test("rejects expired presigned URLs, bad MD5, mismatched keys, and mismatched ETags", async () => {
  const server = startLocalS3Server();
  activeServer = server;

  const init = await fetch(`${server.endpoint}/local/org/key-a?uploads`, {
    method: "POST",
  });
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/u.exec(
    await init.text(),
  )?.[1];
  if (!uploadId) throw new Error("Expected UploadId");

  const payload = new TextEncoder().encode("part-bytes");
  const expired = await fetch(
    `${server.endpoint}/local/org/key-a?uploadId=${uploadId}&partNumber=1&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60`,
    {
      method: "PUT",
      headers: { "Content-MD5": md5Base64(payload) },
      body: payload,
    },
  );
  expect(expired.status).toBe(403);

  const wrongKey = await fetch(
    `${server.endpoint}/local/org/key-b?uploadId=${uploadId}&partNumber=1`,
    {
      method: "PUT",
      headers: { "Content-MD5": md5Base64(payload) },
      body: payload,
    },
  );
  expect(wrongKey.status).toBe(404);

  const badMd5 = await fetch(
    `${server.endpoint}/local/org/key-a?uploadId=${uploadId}&partNumber=1`,
    {
      method: "PUT",
      headers: { "Content-MD5": "AAAAAAAAAAAAAAAAAAAAAA==" },
      body: payload,
    },
  );
  expect(badMd5.status).toBe(400);

  const put = await fetch(
    `${server.endpoint}/local/org/key-a?uploadId=${uploadId}&partNumber=1`,
    {
      method: "PUT",
      headers: { "Content-MD5": md5Base64(payload) },
      body: payload,
    },
  );
  expect(put.status).toBe(200);

  const badComplete = await fetch(
    `${server.endpoint}/local/org/key-a?uploadId=${uploadId}`,
    {
      method: "POST",
      body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"wrong"</ETag></Part></CompleteMultipartUpload>`,
    },
  );
  expect(badComplete.status).toBe(400);
});
