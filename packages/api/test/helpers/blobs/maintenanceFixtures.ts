import {
  createDefaultManagedApiDatabase,
  db,
  type ManagedApiDatabase,
} from "@tearleads/api-shared/postgres";
import {
  blobAuditObjects,
  blobStages,
  blobs,
} from "@tearleads/api-shared/schema";
import { eq, inArray } from "drizzle-orm";
import { createSignedMemoryBlobObjectStore } from "../../../src/adapters/signedMemoryBlobObjectStore";
import { runBlobMaintenance } from "../../../src/services/blobs/blobMaintenance";
import type { ApiServiceRuntime } from "../../../src/services/runtime";
import { sha256Hex } from "../../../src/utils/sha256";
import { uploadBlobObject } from "../blobObjectStore";
import { createServiceTestRuntime } from "../serviceRuntime";

const MAINTENANCE_ORGANIZATION_ID = "fd48148f-2bb0-420d-925a-7007d5c1c40f";

export const MAINTENANCE_HOUR_MS = 60 * 60 * 1000;

export function blobStageStorageKey(
  organizationId: string,
  stageOrBlobId: string,
): string {
  return `organizations/${organizationId}/blob-stages/${stageOrBlobId}`;
}

export async function withMigratedMemoryDatabase<T>(
  work: (context: {
    readonly db: ManagedApiDatabase["db"];
    readonly managed: ManagedApiDatabase;
    readonly runtime: ApiServiceRuntime;
  }) => Promise<T>,
): Promise<T> {
  const managed = createDefaultManagedApiDatabase({ API_DATABASE: "memory" });
  try {
    await managed.migrate();
    return await work({
      db: managed.db,
      managed,
      runtime: createServiceTestRuntime(managed.db),
    });
  } finally {
    await managed.close();
  }
}

export async function seedReclaimableBlob(
  runtime: ApiServiceRuntime,
  input: {
    readonly bytes: string;
    readonly corruptAuditSha256?: string;
    readonly dereferencedAgeHours?: number;
    readonly organizationId?: string;
    readonly upload?: boolean;
  },
): Promise<{
  readonly blobId: string;
  readonly bytes: string;
  readonly sha256: string;
  readonly storageKey: string;
}> {
  const organizationId = input.organizationId ?? MAINTENANCE_ORGANIZATION_ID;
  const blobId = crypto.randomUUID();
  const storageKey = blobStageStorageKey(organizationId, blobId);
  const sha256 = sha256Hex(input.bytes);
  const byteLength = input.bytes.length;
  if (input.upload !== false) {
    await uploadBlobObject(runtime.blobObjectStore, storageKey, input.bytes);
  }
  await runtime.db.insert(blobs).values({
    byteLength,
    dereferencedAt: new Date(
      Date.now() - (input.dereferencedAgeHours ?? 48) * MAINTENANCE_HOUR_MS,
    ),
    id: blobId,
    sha256,
    storageKey,
  });
  await runtime.db.insert(blobAuditObjects).values({
    blobId,
    byteLength,
    historicalBytesRetained: false,
    liveStorageKey: storageKey,
    organizationId,
    retentionMode: "live_only",
    sha256: input.corruptAuditSha256 ?? sha256,
  });
  return { blobId, bytes: input.bytes, sha256, storageKey };
}

export async function seedPrunedPendingAuditBlob(
  runtime: ApiServiceRuntime,
  input: {
    readonly bytes: string;
    readonly deleteAttemptedAgeHours?: number;
    readonly organizationId?: string;
    readonly prunedAgeHours?: number;
  },
): Promise<{
  readonly blobId: string;
  readonly bytes: string;
  readonly storageKey: string;
}> {
  const organizationId = input.organizationId ?? MAINTENANCE_ORGANIZATION_ID;
  const blobId = crypto.randomUUID();
  const storageKey = blobStageStorageKey(organizationId, blobId);
  await uploadBlobObject(runtime.blobObjectStore, storageKey, input.bytes);
  await runtime.db.insert(blobAuditObjects).values({
    blobId,
    byteLength: input.bytes.length,
    historicalBytesRetained: false,
    liveStorageKey: storageKey,
    ...(input.deleteAttemptedAgeHours === undefined
      ? {}
      : {
          objectDeleteAttemptedAt: new Date(
            Date.now() - input.deleteAttemptedAgeHours * MAINTENANCE_HOUR_MS,
          ),
        }),
    organizationId,
    prunedAt: new Date(
      Date.now() - (input.prunedAgeHours ?? 1) * MAINTENANCE_HOUR_MS,
    ),
    retentionMode: "live_only",
    sha256: sha256Hex(input.bytes),
  });
  return { blobId, bytes: input.bytes, storageKey };
}

export async function seedExpiredBlobStage(
  runtime: ApiServiceRuntime,
  input: {
    readonly expiresAt?: Date;
    readonly organizationId?: string;
    readonly sha256?: string;
  } = {},
): Promise<{
  readonly stageId: string;
  readonly storageKey: string;
  readonly uploadId: string;
}> {
  const organizationId = input.organizationId ?? MAINTENANCE_ORGANIZATION_ID;
  const stageId = crypto.randomUUID();
  const storageKey = blobStageStorageKey(organizationId, stageId);
  const { uploadId } = await runtime.blobObjectStore.createMultipartUpload({
    key: storageKey,
  });
  await runtime.db.insert(blobStages).values({
    byteLength: 1,
    expiresAt: input.expiresAt ?? new Date("2000-01-01T00:00:00.000Z"),
    id: stageId,
    organizationId,
    ownerUserId: crypto.randomUUID(),
    sha256: input.sha256 ?? "expired-stage-digest",
    storageKey,
    uploadId,
  });
  return { stageId, storageKey, uploadId };
}

export function createFailingDeleteRuntime(
  shouldFail: (key: string) => boolean,
  errorMessage: string,
): ApiServiceRuntime {
  const objectStore = createSignedMemoryBlobObjectStore();
  return createServiceTestRuntime(db, {
    blobObjectStore: {
      ...objectStore,
      async deleteObject(key) {
        if (shouldFail(key)) {
          throw new Error(errorMessage);
        }
        await objectStore.deleteObject(key);
      },
    },
  });
}

export async function loadBlobAuditStatus(
  blobId: string,
  database: ApiServiceRuntime["db"] = db,
) {
  const [row] = await database
    .select({
      liveStorageKey: blobAuditObjects.liveStorageKey,
      objectDeleteAttemptedAt: blobAuditObjects.objectDeleteAttemptedAt,
      objectDeletedAt: blobAuditObjects.objectDeletedAt,
      prunedAt: blobAuditObjects.prunedAt,
    })
    .from(blobAuditObjects)
    .where(eq(blobAuditObjects.blobId, blobId));
  return row ?? null;
}

export async function loadRemainingStageRows(
  stageId: string,
  database: ApiServiceRuntime["db"] = db,
) {
  return database
    .select({ id: blobStages.id })
    .from(blobStages)
    .where(eq(blobStages.id, stageId));
}

export async function cleanupBlobMaintenanceRows(
  blobIds: readonly string[],
  options: { readonly includeLiveBlobs?: boolean } = {},
): Promise<void> {
  if (blobIds.length === 0) return;
  if (options.includeLiveBlobs) {
    await db.delete(blobs).where(inArray(blobs.id, [...blobIds]));
  }
  await db
    .delete(blobAuditObjects)
    .where(inArray(blobAuditObjects.blobId, [...blobIds]));
}

export async function runBlobMaintenanceCapturingError(
  runtime: ApiServiceRuntime,
  options: Parameters<typeof runBlobMaintenance>[1],
): Promise<unknown> {
  return runBlobMaintenance(runtime, options).then(
    () => null,
    (error: unknown) => error,
  );
}
