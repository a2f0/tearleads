import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  groups,
  organizationGroupTombstones,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import { assertVerifiedContainerGrantReferencesValid } from "./groupReferences";

/** Validates a manifest whose only grant is to `subjectId`. */
function validateGrant(input: {
  readonly organizationId?: string;
  readonly subjectId: string;
  readonly subjectType: "group" | "user";
}): Promise<void> {
  const {
    organizationId = crypto.randomUUID(),
    subjectId,
    subjectType,
  } = input;
  const manifest = {
    state: {
      organizationId,
      directGrants: [{ accessLevel: "read", subjectId, subjectType }],
    },
  } as VerifiedContainerAccessManifest;
  return db.transaction((executor) =>
    assertVerifiedContainerGrantReferencesValid({ executor, manifest }),
  );
}

test("verified container grants reject missing groups after locking references", async () => {
  const missingGroupId = crypto.randomUUID();

  await expect(
    validateGrant({ subjectId: missingGroupId, subjectType: "group" }),
  ).rejects.toMatchObject({
    message: "Container manifest references a missing group",
    status: 409,
  });
});

test("verified container grants reject tombstoned groups even if a catalog row exists", async () => {
  const groupId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  await db.insert(groups).values({
    id: groupId,
    organizationId,
  });
  await db.insert(organizationGroupTombstones).values({
    groupId,
    organizationId,
  });

  await expect(
    validateGrant({ subjectId: groupId, organizationId, subjectType: "group" }),
  ).rejects.toMatchObject({
    message: "Container manifest references a deleted group",
    status: 409,
  });
});

test("verified container grants reject a group from another organization", async () => {
  const groupId = crypto.randomUUID();
  const groupOrganizationId = crypto.randomUUID();
  await db.insert(groups).values({
    id: groupId,
    organizationId: groupOrganizationId,
  });

  await expect(
    validateGrant({
      subjectId: groupId,
      organizationId: crypto.randomUUID(),
      subjectType: "group",
    }),
  ).rejects.toMatchObject({
    message: "Container group grants must stay within the organization",
    status: 409,
  });
});

test("verified container grants accept active users in the organization", async () => {
  const organizationId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(organizationRosterEntries).values({ organizationId, userId });

  await expect(
    validateGrant({ organizationId, subjectId: userId, subjectType: "user" }),
  ).resolves.toBeUndefined();
});

test("verified container grants reject users outside the organization", async () => {
  const userId = crypto.randomUUID();
  await db.insert(organizationRosterEntries).values({
    organizationId: crypto.randomUUID(),
    userId,
  });

  await expect(
    validateGrant({ subjectId: userId, subjectType: "user" }),
  ).rejects.toMatchObject({
    message: "Container user grants require active organization members",
    status: 409,
  });
});

test("verified container grants reject disabled organization users", async () => {
  const organizationId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(organizationRosterEntries).values({
    organizationId,
    status: "disabled",
    userId,
  });

  await expect(
    validateGrant({ organizationId, subjectId: userId, subjectType: "user" }),
  ).rejects.toMatchObject({
    message: "Container user grants require active organization members",
    status: 409,
  });
});

test("verified container grants reject non-canonical group IDs", async () => {
  const groupId = crypto.randomUUID();
  await db.insert(groups).values({
    id: groupId,
    organizationId: crypto.randomUUID(),
  });

  await expect(
    validateGrant({ subjectId: groupId.toUpperCase(), subjectType: "group" }),
  ).rejects.toMatchObject({
    message: "Container manifest references a missing group",
    status: 409,
  });
});
