import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerKeyEpochs,
  containerKeyWraps,
  containerMetadataDocuments,
} from "@tearleads/api-shared/schema";
import {
  type ContainerKeyEpoch,
  type ContainerKeyWrap,
  verifyContainerKekState,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { eq, inArray } from "drizzle-orm";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../test/helpers/api";
import { buildChildCreateRequest } from "../../../test/helpers/containerMutationArtifactKit";
import { loadPrincipalPoliciesForContainerPaths } from "../../../test/helpers/containerMutationRotations";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import {
  purgeOrganization,
  replacePurgedOrganization,
  reservationsOf,
} from "../../../test/helpers/purgedOrganizationRecovery";
import { decodeServedContainerProjection } from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";
import { deleteContainer } from "../containers/deleteContainer";
import { runStartOrganizationTrialWorkflow } from "./organizationBilling";

test("personal organization purge clears and reserves deleted containers so offline owner recovery succeeds", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const ownerOrgId = await getDefaultOrganizationId(owner.userId);
  const ownerRoot = await bootstrapRoot(owner);

  const child = await createChildContainer({
    parent: ownerRoot,
    signer: owner,
  });
  const deletedContainerId = child.containerKek.containerId;
  const deletedMetadataDocumentId = asVerifiedContainerManifest(
    child.accessManifest,
  ).state.metadataDocumentId;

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

test("shared organization purge clears deleted container key material and bindings without reserving ids", async () => {
  const admin = createTestUser();
  await registerAndAuthenticateUsers(admin);
  const orgReq = await createOrganizationRequestBody(admin);
  expect((await submitCreateOrganization(admin, orgReq)).status).toBe(200);
  await runStartOrganizationTrialWorkflow(
    db,
    orgReq.organizationId,
    admin.userId,
  );
  const rootProjRes = await routeApp.request(
    `/containers/${orgReq.rootContainerId}/writer-projection`,
    { headers: { Authorization: `Bearer ${admin.token}` } },
  );
  expect(rootProjRes.status).toBe(200);
  const rootProj = decodeServedContainerProjection(await rootProjRes.json());
  const rootBundle = rootProj.path.at(-1);
  const rootKek = rootProj.containerKeks.at(-1);
  if (!rootBundle || !rootKek) {
    throw new Error("Expected shared root projection bundle and KEK");
  }
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    [rootBundle],
  ]);

  const rootKekState = await verifyContainerKekState({
    containerManifest: asVerifiedContainerManifest(rootBundle),
    keyEpoch: rootKek.keyEpoch as unknown as ContainerKeyEpoch,
    principalPolicies,
    wraps: rootKek.wraps as unknown as ContainerKeyWrap[],
  });
  if (!rootKekState.ok) throw rootKekState.error;

  const child = await createChildContainer({
    parent: {
      bundle: rootBundle,
      kekState: rootKekState.value,
    },
    signer: admin,
  });
  const deletedContainerId = child.containerKek.containerId;
  const deletedMetadataDocumentId = asVerifiedContainerManifest(
    child.accessManifest,
  ).state.metadataDocumentId;

  await deleteContainer(db, {
    containerId: deletedContainerId,
    userId: admin.userId,
  });
  const prePurgeEpochIds = (
    await db
      .select({ id: containerKeyEpochs.id })
      .from(containerKeyEpochs)
      .where(eq(containerKeyEpochs.containerId, deletedContainerId))
  ).map((epoch) => epoch.id);
  expect(prePurgeEpochIds.length).toBeGreaterThan(0);

  await purgeOrganization(orgReq.organizationId);

  expect(
    await db
      .select({ id: containerKeyEpochs.id })
      .from(containerKeyEpochs)
      .where(eq(containerKeyEpochs.containerId, deletedContainerId)),
  ).toEqual([]);
  expect(
    await db
      .select({ id: containerKeyWraps.id })
      .from(containerKeyWraps)
      .where(inArray(containerKeyWraps.containerKeyEpochId, prePurgeEpochIds)),
  ).toEqual([]);
  expect(
    await db
      .select({ containerId: containerMetadataDocuments.containerId })
      .from(containerMetadataDocuments)
      .where(eq(containerMetadataDocuments.containerId, deletedContainerId)),
  ).toEqual([]);
  expect(
    await reservationsOf([deletedContainerId, deletedMetadataDocumentId]),
  ).toEqual([]);
}, 60_000);
