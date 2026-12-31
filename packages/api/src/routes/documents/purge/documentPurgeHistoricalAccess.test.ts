import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documentManifestObservations } from "@tearleads/api-shared/schema";
import { isDocumentPurgeProofResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  grantUserAccess,
  storedContainerFixture,
} from "../../../../test/helpers/containers/containerMutationRoutes";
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
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../../test/helpers/registerUser";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "../../../../test/helpers/servedWriterProjection";

/** Deletes what `userId` observed of the document, or of only one head. */
async function forgetObservations(
  documentId: string,
  userId: string,
  manifestHash?: string,
) {
  await db
    .delete(documentManifestObservations)
    .where(
      and(
        eq(documentManifestObservations.documentId, documentId),
        eq(documentManifestObservations.userId, userId),
        manifestHash === undefined
          ? undefined
          : eq(documentManifestObservations.manifestHash, manifestHash),
      ),
    );
}

test("a formerly linked replica cannot retrieve an unrelated later purge proof", async () => {
  const owner = await registeredUser();
  const formerReplica = await registeredUser();
  const root = await bootstrapRoot(owner);
  const firstChild = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const sharedFirstChild = await grantUserAccess({
    accessLevel: "write",
    ancestors: [root.bundle],
    container: storedContainerFixture(firstChild, root),
    parentKekState: root.kekState,
    recipient: formerReplica,
    signer: owner,
  });
  const firstPath = [root.bundle, sharedFirstChild.bundle];
  const created = await createDocument({
    containerPath: firstPath,
    owner,
    root: sharedFirstChild,
  });
  const formerObservation = await queryDocumentWriterProjectionRequest(
    created.id,
    formerReplica.token,
  );
  expect(formerObservation.status).toBe(200);
  decodeServedDocumentProjection(await formerObservation.json());

  const secondChild = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const secondChildFixture = storedContainerFixture(secondChild, root);
  const secondPath = [root.bundle, secondChildFixture.bundle];
  const linkRequest = await buildDocumentLinkRequest({
    authorizingContainerPath: firstPath,
    child: secondChild,
    createdDocument: created,
    owner,
    root,
  });
  const linked = withDocumentMutationArtifacts(
    linkRequest,
    await commitDocumentLinkSet({
      documentId: created.id,
      operation: "link",
      owner,
      request: linkRequest,
    }),
  );
  const unlinked = await commitDocumentLinkSet({
    documentId: created.id,
    operation: "unlink",
    owner,
    request: await buildDocumentUnlinkRequest({
      child: firstChild,
      linkedDocument: linked,
      owner,
      remainingContainer: secondChildFixture,
      remainingContainerPath: secondPath,
      root,
      unlinkedContainer: sharedFirstChild,
      unlinkedContainerPath: firstPath,
    }),
  });

  const purgeResponse = await postDocumentPurge({
    authorizingContainerPath: secondPath,
    documentId: created.id,
    documentManifestHash: unlinked.manifestHash,
    owner,
    root: secondChildFixture,
  });
  expect(purgeResponse.status, await purgeResponse.clone().text()).toBe(200);

  const proofResponse = await requestDocumentPurgeProof(
    created.id,
    formerReplica.token,
  );
  expect(proofResponse.status).toBe(403);

  const boundedForbiddenResponse = await requestDocumentPurgeProof(
    created.id,
    formerReplica.token,
    "c".repeat(64),
  );
  expect(boundedForbiddenResponse.status).toBe(403);

  const ownerProofResponse = await requestDocumentPurgeProof(
    created.id,
    owner.token,
  );
  expect(ownerProofResponse.status).toBe(200);
  const ownerProof = await ownerProofResponse.json();
  expect(isDocumentPurgeProofResponse(ownerProof)).toBe(true);
  expect(JSON.stringify(ownerProof)).toContain(
    sharedFirstChild.bundle.manifestHash,
  );
  expect(ownerProof.documentManifestContainerPaths.length).toBeGreaterThan(0);
  expect(ownerProof).not.toHaveProperty("documentManifestHistory");
  expect(
    ownerProof.documentManifestPredecessors.map(
      (predecessor: { manifestHash: string }) => predecessor.manifestHash,
    ),
  ).toEqual([linked.manifestHash, created.manifestHash]);

  const boundedProofResponse = await requestDocumentPurgeProof(
    created.id,
    owner.token,
    created.manifestHash,
  );
  expect(boundedProofResponse.status).toBe(200);
  const boundedProof = await boundedProofResponse.json();
  if (!isDocumentPurgeProofResponse(boundedProof)) {
    throw new Error("Expected checkpoint-bounded document purge proof");
  }
  expect(
    boundedProof.documentManifestPredecessors.map(
      (predecessor) => predecessor.manifestHash,
    ),
  ).toEqual([linked.manifestHash, created.manifestHash]);
  for (const predecessor of boundedProof.documentManifestPredecessors) {
    expect(Reflect.get(predecessor.event.event, "eventType")).toMatch(
      /^document\.(create|link)$/,
    );
    expect(predecessor.state).toHaveProperty("documentId", created.id);
  }

  await forgetObservations(created.id, owner.userId, created.manifestHash);
  const unobservedCheckpointResponse = await requestDocumentPurgeProof(
    created.id,
    owner.token,
    created.manifestHash,
  );
  expect(unobservedCheckpointResponse.status).toBe(403);

  // Another observed head still authorizes the default complete history.
  const otherObservationResponse = await requestDocumentPurgeProof(
    created.id,
    owner.token,
  );
  expect(otherObservationResponse.status).toBe(200);
  const otherObservationProof = await otherObservationResponse.json();
  if (!isDocumentPurgeProofResponse(otherObservationProof)) {
    throw new Error("Expected history for a recorded document reader");
  }
  expect(otherObservationProof.documentManifestPredecessors).toHaveLength(2);

  // Purge-path access alone must not disclose the retained document chain.
  await forgetObservations(created.id, owner.userId);
  const unobservedProofResponse = await requestDocumentPurgeProof(
    created.id,
    owner.token,
  );
  expect(unobservedProofResponse.status).toBe(200);
  const unobservedProof = await unobservedProofResponse.json();
  if (!isDocumentPurgeProofResponse(unobservedProof)) {
    throw new Error("Expected purge-time snapshot for an unobserved document");
  }
  expect(unobservedProof.documentManifestPredecessors).toEqual([]);
});
