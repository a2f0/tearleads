import { expect, test } from "bun:test";
import { QueryDocumentWriterProjectionsWireResponseSchema } from "@tearleads/validators/response";
import { grantContainerThroughReadGroup } from "../../../test/helpers/containers/containerGroupGrant";
import {
  createPureApiDocument,
  fetchDocumentProjection,
  linkPureApiDocument,
  syncPureApiDocument,
} from "../../../test/helpers/documents/pureApiDocumentOps";
import { createChildContainerFixture } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { getPolicy } from "../../../test/helpers/principalPolicyReadFixtures";
import {
  expectContainerProjectionDenied,
  postContainerMutationAs,
  setupOwnerAndReaderWithRecoveredRoot,
} from "../../../test/helpers/principals/principalRouteFixtures";
import { expectPublicProjectionPolicyEvidence } from "../../../test/helpers/principals/projectionPolicyEvidenceAssertions";
import { queryDocumentWriterProjectionRequest } from "../../../test/helpers/servedWriterProjection";

test("an organization member verifies a document's inaccessible sibling-container citation", async () => {
  const { organizationId, owner, reader, root } =
    await setupOwnerAndReaderWithRecoveredRoot();
  const children = [];
  for (const member of [reader, undefined]) {
    const child = await createChildContainerFixture({
      parent: root,
      signer: owner,
    });
    const grant = await grantContainerThroughReadGroup({
      actor: owner,
      member,
      container: {
        bundle: await accessManifestFromContainerResponse(child.response),
        kekState: await kekStateFromContainerResponse(child.response),
        plaintextKek: child.plaintextKek,
      },
      parentKekState: root.kekState,
      parentPath: [root.bundle],
    });
    children.push({ ...grant, plaintextKek: child.plaintextKek });
  }
  const [readable, sibling] = children;
  if (!readable || !sibling)
    throw new Error("Expected two group-granted children");

  const created = await createPureApiDocument({
    containerId: sibling.response.containerId,
    owner,
  });
  const written = await syncPureApiDocument({
    documentId: created.documentId,
    writer: owner,
  });
  expect(written.status, JSON.stringify(written.body)).toBe(200);
  await linkPureApiDocument({
    documentId: created.documentId,
    owner,
    targetContainerId: readable.response.containerId,
  });

  // Active roster membership permits group policy reads, but never grants
  // access to this sibling container's content.
  expect((await getPolicy(reader, "group", sibling.groupId)).status).toBe(200);
  await expectContainerProjectionDenied(
    sibling.response.containerId,
    reader.token,
  );

  const served = await queryDocumentWriterProjectionRequest(
    created.documentId,
    reader.token,
  );
  expect(served.status).toBe(200);
  const wire = QueryDocumentWriterProjectionsWireResponseSchema.parse(
    await served.json(),
  );
  const policyEvidence = wire.policyEvidenceByOrganization[organizationId];
  if (!policyEvidence) throw new Error("Expected organization policy evidence");
  const item = wire.results[0];
  if (!item || "failure" in item)
    throw new Error("Expected a served document projection");
  expectPublicProjectionPolicyEvidence(policyEvidence);
  expect(
    policyEvidence.groups.some(
      (group) => group.head.principalId === sibling.groupId,
    ),
  ).toBe(true);
  for (const path of item.projection.authorizingContainerPaths)
    expect(path).not.toHaveProperty("policyEvidence");

  const readerProjection = await fetchDocumentProjection(
    reader,
    created.documentId,
  );
  const pullRes = await postContainerMutationAs(
    reader,
    `/documents/${created.documentId}/sync`,
    {
      contentKeyEpoch: readerProjection.contentKeyBundle.contentKeyEpoch,
      expectedLinkSetManifestHash:
        readerProjection.documentManifest.manifestHash,
      expectedTargetHash: readerProjection.contentKeyBundle.targetHash,
      localVersionVector: null,
      outgoingUpdates: [],
      supportsPullPagination: true,
    },
  );
  expect(pullRes.status).toBe(200);
  const pullBody = (await pullRes.json()) as {
    readonly updates: readonly { readonly id: string }[];
  };
  expect(pullBody.updates.map((u) => u.id)).toEqual([written.updateId]);
  expect((await getPolicy(reader, "group", sibling.groupId)).status).toBe(200);
}, 30_000);
