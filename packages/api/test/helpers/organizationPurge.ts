import { db } from "@tearleads/api-shared/postgres";
import {
  blobAuditObjects,
  blobs,
  containers,
  organizationBilling,
  organizations,
  users,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { createSignedMemoryBlobObjectStore as createMemoryBlobObjectStore } from "../../src/adapters/signedMemoryBlobObjectStore";
import { sha256Hex } from "../../src/utils/sha256";
import { uploadBlobObject } from "./blobs/blobObjectStore";
import { registerUser } from "./registerUser";

export async function registerOrganization(): Promise<string> {
  const user = createTestUser();
  await registerUser(user);
  const [row] = await db
    .select({ organizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, user.userId));
  invariant(row, "expected registered user");
  return row.organizationId;
}

export async function loadOrganizationGroupIds(organizationId: string) {
  const [organization] = await db
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  invariant(organization, "expected organization groups");
  return organization;
}

export async function markOrganizationDueForPurge(
  organizationId: string,
  now: Date,
  options?: {
    readonly disabledAtOffsetMs?: number;
    readonly purgeAfterOffsetMs?: number;
  },
): Promise<void> {
  const purgeAfter = new Date(
    now.getTime() - (options?.purgeAfterOffsetMs ?? 1),
  );
  await db
    .update(organizationBilling)
    .set({
      ...(options?.disabledAtOffsetMs !== undefined
        ? { disabledAt: new Date(now.getTime() - options.disabledAtOffsetMs) }
        : {}),
      purgeAfter,
      status: "disabled",
    })
    .where(eq(organizationBilling.organizationId, organizationId));
}

export async function listOrganizationContainerIds(
  organizationId: string,
): Promise<string[]> {
  return (
    await db
      .select({ id: containers.id })
      .from(containers)
      .where(eq(containers.organizationId, organizationId))
  ).map((row) => row.id);
}

export async function readOrganizationBillingStatus(organizationId: string) {
  const [billing] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  return billing?.status;
}

async function insertStagedOrganizationBlob(
  organizationId: string,
  options?: {
    readonly bytes?: string;
    readonly dereferencedAt?: Date;
  },
): Promise<{
  readonly blobId: string;
  readonly bytes: string;
  readonly storageKey: string;
}> {
  const blobId = crypto.randomUUID();
  const storageKey = `organizations/${organizationId}/blob-stages/${blobId}`;
  const bytes = options?.bytes ?? `blob:${blobId}`;
  const sha256 = await sha256Hex(bytes);
  await db.insert(blobs).values({
    id: blobId,
    storageKey,
    sha256,
    byteLength: bytes.length,
    ...(options?.dereferencedAt
      ? { dereferencedAt: options.dereferencedAt }
      : {}),
  });
  await db.insert(blobAuditObjects).values({
    blobId,
    byteLength: bytes.length,
    historicalBytesRetained: false,
    liveStorageKey: storageKey,
    organizationId,
    retentionMode: "live_only",
    sha256,
  });
  return { blobId, bytes, storageKey };
}

export async function insertDereferencedBlob(
  organizationId: string,
  dereferencedAt: Date,
): Promise<string> {
  const { blobId } = await insertStagedOrganizationBlob(organizationId, {
    dereferencedAt,
  });
  return blobId;
}

export async function deleteTestBlob(blobId: string): Promise<void> {
  await db.delete(blobs).where(eq(blobs.id, blobId));
  await db.delete(blobAuditObjects).where(eq(blobAuditObjects.blobId, blobId));
}

export async function seedOrganizationDueForBlobPurge(now: Date) {
  const organizationId = await registerOrganization();
  await markOrganizationDueForPurge(organizationId, now);
  const { bytes, storageKey } = await insertStagedOrganizationBlob(
    organizationId,
    { bytes: "remote organization bytes" },
  );
  const objectStore = createMemoryBlobObjectStore();
  await uploadBlobObject(objectStore, storageKey, bytes);
  return { objectStore, organizationId, storageKey };
}
