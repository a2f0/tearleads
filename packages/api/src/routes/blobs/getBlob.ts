import {
  blobWireHeaderNames,
  getBlobBytesOperation,
  operationRoutePath,
  reportMissingBlobBytesOperation,
} from "@tearleads/validators/operation";
import type { ReportMissingBlobBytesResponse } from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  GetBlobError,
  getBlobBytes,
  reportMissingBlobBytes,
} from "../../services/blobs/getBlob";
import type { ApiServiceRuntime } from "../../services/runtime";
import { pathParamsValidator } from "../../validators/pathParams";
import { respondToStatusError } from "../errorResponse";

interface GetBlobRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function buildBlobBytesHeaders(blob: {
  readonly blobId: string;
  readonly byteLength: number;
  readonly sha256: string;
}): HeadersInit {
  return {
    "Access-Control-Expose-Headers": [
      "Content-Length",
      blobWireHeaderNames.blobByteLength,
      blobWireHeaderNames.blobId,
      blobWireHeaderNames.blobSha256,
    ].join(", "),
    "Cache-Control": "no-store",
    "Content-Length": blob.byteLength.toString(),
    "Content-Type": "application/octet-stream",
    [blobWireHeaderNames.blobByteLength]: blob.byteLength.toString(),
    [blobWireHeaderNames.blobId]: blob.blobId,
    [blobWireHeaderNames.blobSha256]: blob.sha256,
  };
}

export function respondToGetBlobError(c: Context, error: unknown): Response {
  return respondToStatusError(
    c,
    error,
    GetBlobError,
    error instanceof GetBlobError && error.code
      ? { code: error.code, status: error.status }
      : undefined,
  );
}

function registerBlobIdOperation(
  route: Hono,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation:
    | typeof getBlobBytesOperation
    | typeof reportMissingBlobBytesOperation,
  handle: (
    c: Context<SessionEnv>,
    blobId: string,
    userId: string,
  ) => Promise<Response>,
) {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    pathParamsValidator(operation.params),
    async (c) => {
      const { blobId } = c.req.valid("param");
      try {
        return await handle(c, blobId, c.get("session").userId);
      } catch (error) {
        return respondToGetBlobError(c, error);
      }
    },
  );
}

export function createGetBlobRoute({ requireAuth, runtime }: GetBlobRouteDeps) {
  const getBlobRoute = new Hono();

  registerBlobIdOperation(
    getBlobRoute,
    requireAuth,
    getBlobBytesOperation,
    async (_c, blobId, userId) => {
      const blob = await getBlobBytes(runtime, { blobId, userId });
      return new Response(blob.encryptedBytes, {
        headers: buildBlobBytesHeaders(blob),
      });
    },
  );

  registerBlobIdOperation(
    getBlobRoute,
    requireAuth,
    reportMissingBlobBytesOperation,
    async (c, blobId, userId) =>
      c.json<ReportMissingBlobBytesResponse>(
        await reportMissingBlobBytes(runtime, { blobId, userId }),
      ),
  );

  return getBlobRoute;
}
