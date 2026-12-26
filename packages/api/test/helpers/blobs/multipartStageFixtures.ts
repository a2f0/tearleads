import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { blobStages } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { SessionEnv } from "../../../src/middleware/session";
import { createRouteApp } from "../../../src/routeApp";
import {
  cleanupExpiredBlobStages,
  initiateMultipartBlobStage,
} from "../../../src/services/blobs/multipartStage";
import type { ApiServiceRuntime } from "../../../src/services/runtime";
import { sha256Hex } from "../../../src/utils/sha256";
import { blobObjectBytes } from "../blobObjectStore";
import { createBlobStageOwner } from "../blobStageOwner";
import {
  completeStageAsBind,
  declaredFirstPart,
  uploadSignedStagePart,
  uploadStagePart,
} from "../blobStageParts";
import { createServiceTestRuntime } from "../serviceRuntime";
import { observeTransactionProgress } from "../transactionProgress";
import { blobStageStorageKey } from "./maintenanceFixtures";

function createMultipartTextStageInput(encryptedBytes: string) {
  const byteLength = new TextEncoder().encode(encryptedBytes).byteLength;
  return {
    byteLength,
    firstParts: declaredFirstPart(byteLength),
    sha256: sha256Hex(encryptedBytes),
  };
}

export async function expectErrorInstance<TError extends Error>(
  promise: Promise<unknown>,
  ErrorClass: abstract new (...args: never[]) => TError,
  label: string,
): Promise<TError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ErrorClass);
    return error as TError;
  }
  throw new Error(`Expected ${label} to fail`);
}

export async function stageMultipartTextBlob(
  runtime: ApiServiceRuntime,
  input: {
    readonly complete?: boolean;
    readonly encryptedBytes: string;
    readonly organizationId: string;
    readonly putSignedPart?: (
      url: string,
      bytes: Uint8Array,
    ) => Promise<unknown>;
    readonly upload?: boolean;
    readonly uploadedBytes?: string;
    readonly userId: string;
  },
) {
  const initiated = await initiateMultipartBlobStage(runtime, {
    ...createMultipartTextStageInput(input.encryptedBytes),
    organizationId: input.organizationId,
    userId: input.userId,
  });
  const storageKey = blobStageStorageKey(
    input.organizationId,
    initiated.stageId,
  );
  if (input.upload !== false) {
    const partInput = {
      bytes: blobObjectBytes(input.uploadedBytes ?? input.encryptedBytes),
      partNumber: 1,
      stageId: initiated.stageId,
      uploadId: initiated.uploadId,
      userId: input.userId,
    };
    if (input.putSignedPart) {
      await uploadSignedStagePart(runtime, input.putSignedPart, partInput);
    } else {
      await uploadStagePart(runtime, partInput);
    }
  }
  if (input.complete) {
    await completeStageAsBind(runtime, {
      stageId: initiated.stageId,
      userId: input.userId,
    });
  }
  return { ...initiated, storageKey };
}

export async function expireOwnerStages(
  database: ApiServiceRuntime["db"],
  ownerUserId: string,
  expiresAt: Date,
): Promise<void> {
  await database
    .update(blobStages)
    .set({ expiresAt })
    .where(eq(blobStages.ownerUserId, ownerUserId));
}

export async function listOwnerStageIds(
  database: ApiServiceRuntime["db"],
  ownerUserId: string,
): Promise<string[]> {
  const rows = await database
    .select({ id: blobStages.id })
    .from(blobStages)
    .where(eq(blobStages.ownerUserId, ownerUserId));
  return rows.map((row) => row.id);
}

export function listOrganizationStages(
  organizationId: string,
  database: ApiServiceRuntime["db"] = db,
) {
  return database
    .select()
    .from(blobStages)
    .where(eq(blobStages.organizationId, organizationId));
}

export function startTrackedExpiryCleanup(
  runtime: ApiServiceRuntime,
  input: {
    readonly expiresAt: string | Date;
    readonly storageKey: string;
  },
): {
  readonly getDeletes: () => number;
  readonly promise: ReturnType<typeof cleanupExpiredBlobStages>;
} {
  let deletes = 0;
  const promise = cleanupExpiredBlobStages(
    {
      ...runtime,
      blobObjectStore: {
        ...runtime.blobObjectStore,
        deleteObject: async (key) => {
          if (key === input.storageKey) deletes += 1;
          await runtime.blobObjectStore.deleteObject(key);
        },
      },
    },
    { now: new Date(input.expiresAt) },
  );
  return {
    getDeletes: () => deletes,
    promise,
  };
}

export function wrapRuntimeAbortTracking(
  runtime: ApiServiceRuntime,
  options: {
    readonly abortFails: boolean;
    readonly onCreateMultipartUpload?: () => Promise<void>;
  },
) {
  const store = runtime.blobObjectStore;
  let uploads = 0;
  let aborts = 0;
  runtime.blobObjectStore = {
    ...store,
    ...(options.onCreateMultipartUpload
      ? {
          createMultipartUpload: async (request) => {
            const upload = await store.createMultipartUpload(request);
            uploads += 1;
            await options.onCreateMultipartUpload?.();
            return upload;
          },
        }
      : {}),
    abortMultipartUpload: async (request) => {
      aborts += 1;
      if (options.abortFails) throw new Error("abort unavailable");
      return store.abortMultipartUpload(request);
    },
  };
  return {
    getAborts: () => aborts,
    getUploads: () => uploads,
  };
}

export async function expectTransactionBlockedBy(input: {
  readonly blockerPid: number;
  readonly finished: () => boolean;
  readonly pid: number;
  readonly queryFragment: string;
}): Promise<void> {
  const observed = await observeTransactionProgress({
    finished: input.finished,
    pid: input.pid,
    progressed: () => false,
  });
  expect(observed.outcome).toBe("blocked");
  expect(observed.activity).toMatchObject({
    blockers: [input.blockerPid],
    query: expect.stringContaining(input.queryFragment),
  });
}

export function createMultipartRouteApp(
  userId: string,
  runtime: ApiServiceRuntime = createServiceTestRuntime(),
) {
  return createRouteApp({
    requireAuth: createMiddleware<SessionEnv>(async (c, next) => {
      c.set("session", {
        createdAt: Date.now(),
        fingerprint: "test-fingerprint",
        id: "test-session",
        ipAddresses: [],
        lastActiveAt: Date.now(),
        lastActiveIp: null,
        twoFactorRequiredOrganizationIds: [],
        twoFactorVerified: false,
        userId,
      });
      return next();
    }),
    runtime,
  });
}

export function postMultipartStageRoute(
  app: ReturnType<typeof createRouteApp>,
  body: Record<string, unknown>,
) {
  return app.request("/blobs/stages/multipart", {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

export async function createStageOwnerRuntime(
  runtime: ApiServiceRuntime = createServiceTestRuntime(),
) {
  const owner = await createBlobStageOwner();
  return { ...owner, runtime };
}

export async function clearStageCompletedAt(
  database: ApiServiceRuntime["db"],
  stageId: string,
): Promise<void> {
  await database
    .update(blobStages)
    .set({ completedAt: null })
    .where(eq(blobStages.id, stageId));
}

export async function expectJsonResponse(
  response: Response,
  status: number,
  expectedBody: Record<string, unknown>,
): Promise<void> {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toEqual(expectedBody);
}
