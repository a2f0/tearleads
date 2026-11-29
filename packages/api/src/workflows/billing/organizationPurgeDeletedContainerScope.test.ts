import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerKeyEpochs,
  containerKeyWraps,
  containerMetadataDocuments,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq, inArray } from "drizzle-orm";
import { buildChildCreateRequest } from "../../../test/helpers/containerMutationArtifactKit";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import {
  purgeOrganization,
  replacePurgedOrganization,
  reservationsOf,
} from "../../../test/helpers/purgedOrganizationRecovery";
import { routeApp } from "../../routeApp";
import { deleteContainer } from "../containers/deleteContainer";

test("organization billing purge clears and reserves deleted containers so offline owner recovery succeeds", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const ownerOrgId = await getDefaultOrganizationId(owner.userId);
  const ownerRoot = await bootstrapRoot(owner);

  const child = await createChildContainer({
    parent: ownerRoot,
    signer: owner,
  });
  const deletedContainerId = child.containerKek.containerId;
  const deletedMetadataDocumentId = (
    child.accessManifest.state as { metadataDocumentId?: string }
  ).metadataDocumentId;
  if (!deletedMetadataDocumentId) {
    throw new Error("Expected metadataDocumentId");
  }

  await deleteContainer(db, {
    containerId: deletedContainerId,
    userId: owner.userId,
  });
  const prePurgeEpochIds = (
    await db
      .select({ id: containerKeyEpochs.id })
      .from(containerKeyEpochs)
      .where(eq(containerKeyEpochs.containerId, deletedContainerId))
  ).map((epoch) => epoch.id);
  expect(prePurgeEpochIds.length).toBeGreaterThan(0);

  await purgeOrganization(ownerOrgId);

  const orphanedEpochs = await db
    .select({ id: containerKeyEpochs.id })
    .from(containerKeyEpochs)
    .where(eq(containerKeyEpochs.containerId, deletedContainerId));
  expect(orphanedEpochs).toEqual([]);
  const orphanedWraps = await db
    .select({ id: containerKeyWraps.id })
    .from(containerKeyWraps)
    .where(inArray(containerKeyWraps.containerKeyEpochId, prePurgeEpochIds));
  expect(orphanedWraps).toEqual([]);
  const orphanedBindings = await db
    .select({ containerId: containerMetadataDocuments.containerId })
    .from(containerMetadataDocuments)
    .where(eq(containerMetadataDocuments.containerId, deletedContainerId));
  expect(orphanedBindings).toEqual([]);

  expect(
    await reservationsOf([deletedContainerId, deletedMetadataDocumentId]),
  ).toEqual(
    [
      `container:${deletedContainerId} ${owner.userId} ${ownerOrgId}`,
      `document:${deletedMetadataDocumentId} ${owner.userId} ${ownerOrgId}`,
    ].sort(),
  );

  await replacePurgedOrganization(owner, ownerOrgId);
  const replacementRoot = await bootstrapRoot(owner);
  const recreateBody = await buildChildCreateRequest({
    containerId: deletedContainerId,
    metadataDocumentId: deletedMetadataDocumentId,
    root: replacementRoot,
    signer: owner,
  });
  const recreateResp = await routeApp.request("/containers", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(recreateBody),
  });
  expect(recreateResp.status).toBe(200);
}, 60_000);
