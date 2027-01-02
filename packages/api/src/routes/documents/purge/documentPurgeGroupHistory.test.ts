import { expect, test } from "bun:test";
import { getDocumentPurgeProofOperation } from "@tearleads/validators/operation";
import { grantContainerThroughReadGroup } from "../../../../test/helpers/containers/containerGroupGrant";
import { withDocumentMutationArtifacts } from "../../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
} from "../../../../test/helpers/documents/documentLinkMutation";
import {
  postDocumentPurge,
  requestDocumentPurgeProof,
} from "../../../../test/helpers/documents/documentPurge";
import { buildDocumentPullSyncRequest } from "../../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import { createChildContainerFixture } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { followPreparedProjectionResponse } from "../../../../test/helpers/projectionRouteHistory";
import { recoverRegisteredRootKek } from "../../../../test/helpers/registeredRootKek";

test("API purge proof retains an old group-only citation and sync rejects a purged document", async () => {
  const { owner, root: initialRoot } = await registeredRoot();
  const root = await recoverRegisteredRootKek({ owner, root: initialRoot });
  const groupedChild = await createChildContainerFixture({
    parent: root,
    signer: owner,
  });
  const grouped = await grantContainerThroughReadGroup({
    actor: owner,
    container: {
      bundle: await accessManifestFromContainerResponse(groupedChild.response),
      kekState: await kekStateFromContainerResponse(groupedChild.response),
      plaintextKek: groupedChild.plaintextKek,
    },
    parentKekState: root.kekState,
    parentPath: [root.bundle],
  });
  const later = await createChildContainerFixture({
    parent: root,
    signer: owner,
  });
  const created = await createDocument({ owner, root });
  let current = created;
  // The second link/unlink pair leaves the group's container cited only by
  // older document events, never by the terminal head or purge path.
  for (const child of [grouped.response, later.response]) {
    const linkRequest = await buildDocumentLinkRequest({
      child,
      createdDocument: current,
      owner,
      root,
    });
    const linked = await commitDocumentLinkSet({
      documentId: created.id,
      operation: "link",
      owner,
      request: linkRequest,
    });
    const unlinkRequest = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
      owner,
      root,
    });
    const unlinked = await commitDocumentLinkSet({
      documentId: created.id,
      operation: "unlink",
      owner,
      request: unlinkRequest,
    });
    current = withDocumentMutationArtifacts(unlinkRequest, {
      ...unlinked,
      createdAt: created.createdAt,
    });
  }
  const purged = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: current.manifestHash,
    owner,
    root,
  });
  expect(purged.status, await purged.clone().text()).toBe(200);

  const readProof = async () => {
    const response = await followPreparedProjectionResponse(() =>
      requestDocumentPurgeProof(created.id, owner.token),
    );
    expect(response.status).toBe(200);
    return getDocumentPurgeProofOperation.responses[200].parse(
      await response.json(),
    );
  };
  const proof = await readProof();
  expect(proof.documentManifestPredecessors).toHaveLength(4);
  expect(
    proof.policyEvidence.groups.some(
      (policy) => policy.head.principalId === grouped.groupId,
    ),
  ).toBe(true);
  const terminalCitations = Reflect.get(
    proof.documentManifest.event.event,
    "dependencyManifestHashes",
  );
  expect(Array.isArray(terminalCitations)).toBe(true);
  expect(terminalCitations).not.toContain(
    grouped.response.accessManifest.manifestHash,
  );
  const syncAfterPurge = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    buildDocumentPullSyncRequest({
      contentKeyEpoch: current.contentKeyBundle.contentKeyEpoch,
      id: created.id,
      manifestHash: current.manifestHash,
      targetHash: current.contentKeyBundle.targetHash,
    }),
  );
  expect(syncAfterPurge.status).toBe(404);
  expect(await readProof()).toEqual(proof);
}, 30_000);
