import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containerMetadataDocuments } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import {
  createOrganizationWithMember,
  insertRosterProfileContainer,
  loadRosterProfileDocumentId,
  putRosterProfile,
} from "../../../test/helpers/organizations/organizationRosterProfile";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

/**
 * The actor writes roster container metadata, then binds it to `userId`'s
 * roster entry; the route must refuse it and leave the entry unbound.
 */
async function expectMetadataBindingRefused(input: {
  readonly actor: TestUser;
  readonly organizationId: string;
  readonly userId: string;
}): Promise<void> {
  const { actor, organizationId, userId } = input;
  const containerId = await insertRosterProfileContainer(input);
  const metadataDocument = await createCurrentDocumentProjection({
    containerIds: [containerId],
    createdByFingerprint: actor.fingerprint,
    organizationId,
  });
  await db.insert(containerMetadataDocuments).values({
    containerId,
    documentId: metadataDocument.id,
  });

  const response = await putRosterProfile({
    organizationId,
    profileDocumentId: metadataDocument.id,
    token: actor.token,
    userId,
  });

  expect(response.status).toBe(400);
  expect(
    await loadRosterProfileDocumentId({ organizationId, userId }),
  ).toBeNull();
}

test("members cannot bind roster container metadata as their profile", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  await expectMetadataBindingRefused({
    actor,
    organizationId,
    userId: actor.userId,
  });
});

test("admins cannot bind roster container metadata to a member", async () => {
  const { actor, member, organizationId } =
    await createOrganizationWithMember();
  await expectMetadataBindingRefused({
    actor,
    organizationId,
    userId: member.userId,
  });
});
