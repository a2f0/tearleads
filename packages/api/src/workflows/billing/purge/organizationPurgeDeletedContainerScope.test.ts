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
} from "../../../../test/helpers/api";
import {
  buildMetadataDocumentCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../../test/helpers/containers/containerCreateRequests";
import { deleteContainerAs } from "../../../../test/helpers/containers/containerDelete";
import { buildChildCreateRequest } from "../../../../test/helpers/containers/containerMutationArtifactKit";
import { loadPrincipalPoliciesForContainerPaths } from "../../../../test/helpers/containers/containerMutationRotations";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../../test/helpers/organizations/organizationMembership";
import {
  purgeOrganization,
  replacePurgedOrganization,
  reservationsOf,
} from "../../../../test/helpers/organizations/purgedOrganizationRecovery";
import { registerAndAuthenticateUsers } from "../../../../test/helpers/principalPolicyReadFixtures";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../../routeApp";
import { runStartOrganizationTrialWorkflow } from "../organizationBilling";

test("personal organization purge clears deleted container key material while keeping its retired binding", async () => {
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

  expect((await deleteContainerAs(deletedContainerId, owner)).status).toBe(200);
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
  const retainedBindings = await db
    .select({ containerId: containerMetadataDocuments.containerId })
    .from(containerMetadataDocuments)
    .where(eq(containerMetadataDocuments.containerId, deletedContainerId));
  expect(retainedBindings).toHaveLength(1);

  expect(
    await reservationsOf([deletedContainerId, deletedMetadataDocumentId]),
  ).toEqual([]);

  await replacePurgedOrganization(owner, ownerOrgId);
  const replacementRoot = await bootstrapRoot(owner);
  // Both the deleted container ID and its retired metadata ID stay blocked by
  // the retained container_metadata_documents binding.
  for (const metadataDocumentId of [
    deletedMetadataDocumentId,
    crypto.randomUUID(),
  ]) {
    const recreateBody = await buildChildCreateRequest({
      containerId: deletedContainerId,
      metadataDocumentId,
      root: replacementRoot,
      signer: owner,
    });
    const recreateResp = await routeApp.request(
      "/containers/with-metadata-document",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          await withMetadataDocumentForCreate({
            container: recreateBody,
            parent: replacementRoot.bundle,
            signer: owner,
          }),
        ),
      },
    );
    expect(recreateResp.status).toBe(409);
  }
}, 60_000);

test("shared organization purge clears deleted container key material while retaining retired metadata bindings", async () => {
  const admin = createTestUser();
  await registerAndAuthenticateUsers(admin);
  const orgReq = await createOrganizationRequestBody(admin);
  expect((await submitCreateOrganization(admin, orgReq)).status).toBe(200);
  await runStartOrganizationTrialWorkflow(
    db,
    orgReq.organizationId,
    admin.userId,
  );
  const rootProjRes = await queryContainerWriterProjectionRequest(
    orgReq.rootContainerId,
    admin.token,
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

  expect((await deleteContainerAs(deletedContainerId, admin)).status).toBe(200);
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
  ).toHaveLength(1);
  expect(
    await reservationsOf([deletedContainerId, deletedMetadataDocumentId]),
  ).toEqual([]);
}, 60_000);

test("purging an organization after deleting a folder with metadata document rows keeps its metadata ID retired without re-reserving it", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const ownerOrgId = await getDefaultOrganizationId(owner.userId);
  const ownerRoot = await bootstrapRoot(owner);

  const folderId = crypto.randomUUID();
  const metadataDocumentId = crypto.randomUUID();
  const containerReq = await buildChildCreateRequest({
    containerId: folderId,
    metadataDocumentId,
    root: ownerRoot,
    signer: owner,
  });
  const metadataReq = await buildMetadataDocumentCreateRequest({
    containerId: folderId,
    containerRequest: containerReq,
    parent: ownerRoot.bundle,
    signer: owner,
  });
  const created = await routeApp.request("/containers/with-metadata-document", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      container: containerReq,
      metadataDocument: metadataReq,
    }),
  });
  expect(created.status).toBe(200);

  expect((await deleteContainerAs(folderId, owner)).status).toBe(200);
  await purgeOrganization(ownerOrgId);

  expect(
    await db
      .select({ id: containerKeyEpochs.id })
      .from(containerKeyEpochs)
      .where(eq(containerKeyEpochs.containerId, folderId)),
  ).toEqual([]);
  expect(
    await db
      .select({ containerId: containerMetadataDocuments.containerId })
      .from(containerMetadataDocuments)
      .where(eq(containerMetadataDocuments.documentId, metadataDocumentId)),
  ).toHaveLength(1);
  // Retired metadata ID is neither freed nor re-reserved in purged_object_reservations.
  expect(await reservationsOf([folderId, metadataDocumentId])).toEqual([]);
}, 60_000);
