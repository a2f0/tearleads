import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessEvents } from "@tearleads/api-shared/schema";
import {
  isContainerCreateWithMetadataDocumentResponse,
  isContainerDeleteResponse,
  isContainerKekLogResponse,
  isContainerReciteResponse,
  isContainerRotationResponse,
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containerCreateRequests";
import { buildContainerDeleteRequest } from "../../../test/helpers/containerDelete";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
  loadPrincipalPoliciesForContainerPaths,
} from "../../../test/helpers/containerMutationRotations";
import { buildReciteRequest } from "../../../test/helpers/containerRecite";
import { buildGrantRequest } from "../../../test/helpers/containerShareRequests";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createGroupRequest } from "../../../test/helpers/organizationGroup";
import { addMemberGroupUser } from "../../../test/helpers/organizationMember";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principalPolicy";
import {
  buildManagedGroupGrantMutation,
  signGroupSuccessor,
  submitSuccessor,
} from "../../../test/helpers/rotatedReadGroupGrant";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";

type PinnedCheckpoint = { readonly root: string; readonly size: number };

function knownHeader(
  logId: string,
  seen: PinnedCheckpoint,
  witnessed: PinnedCheckpoint,
) {
  return {
    [logId]: { seenTreeSize: seen.size, witnessedTreeSize: witnessed.size },
  };
}

describe("Gate 3 Slice 6a container and writer-projection proof envelopes", () => {
  test("all 8 container routes and both writer-projection queries serve Rust-verified proofs", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-containers", 0x85);
    const alice = await registerActorInTransparencyLog(app);
    const bob = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;

    let pinnedSeen: PinnedCheckpoint | undefined;
    let pinnedWitnessed: PinnedCheckpoint | undefined;
    const postJson = async (path: string, body: unknown) => {
      const res = await app.request(path, {
        body: JSON.stringify(body),
        headers: transparencyAuthHeaders(
          alice.token,
          pinnedSeen && pinnedWitnessed
            ? knownHeader(provisioned.logId, pinnedSeen, pinnedWitnessed)
            : undefined,
          true,
        ),
        method: "POST",
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
      return res.json();
    };
    const verifyAndAdvancePin = async (
      envelope: unknown,
      minInclusions: number,
    ) => {
      const bundle = await verifyProofEnvelopeInRust({
        envelope,
        minInclusions,
        pinnedSeen,
        pinnedWitnessed,
        provisioned,
        witness,
      });
      pinnedSeen = {
        root: bundle.currentCheckpoint.logRoot,
        size: bundle.currentCheckpoint.treeSize,
      };
      pinnedWitnessed = {
        root: bundle.witnessedCheckpoint.logRoot,
        size: bundle.witnessedCheckpoint.treeSize,
      };
      return bundle;
    };

    // 1. POST /containers/with-metadata-document (child + sibling destination)
    const childId = crypto.randomUUID();
    const childCreated = await postJson(
      "/containers/with-metadata-document",
      await withMetadataDocumentForCreate({
        container: await buildCreateRequest({
          containerId: childId,
          parent: root.bundle,
          parentKekState: root.kekState,
          signer: alice,
        }),
        parent: root.bundle,
        signer: alice,
      }),
    );
    expect(isContainerCreateWithMetadataDocumentResponse(childCreated)).toBe(
      true,
    );
    await verifyAndAdvancePin(childCreated.transparencyProof, 3);

    const siblingId = crypto.randomUUID();
    const siblingCreated = await postJson(
      "/containers/with-metadata-document",
      await withMetadataDocumentForCreate({
        container: await buildCreateRequest({
          containerId: siblingId,
          parent: root.bundle,
          parentKekState: root.kekState,
          signer: alice,
        }),
        parent: root.bundle,
        signer: alice,
      }),
    );
    await verifyAndAdvancePin(siblingCreated.transparencyProof, 3);
    const siblingBundle = await accessManifestFromContainerResponse(
      siblingCreated.container,
    );
    const siblingKek = await kekStateFromContainerResponse(
      siblingCreated.container,
    );

    // 2. Enroll Bob in Alice's org through `app` (so org/member policy v2 is
    //    logged), then POST /containers/:containerId/share.
    await addMemberGroupUser({
      actor: alice,
      memberUserId: bob.userId,
      organizationId: orgId,
      request: (path, init) => app.request(path, init),
    });
    let childBundle = await accessManifestFromContainerResponse(
      childCreated.container,
    );
    let childKek = await kekStateFromContainerResponse(childCreated.container);
    const shareRes = await postJson(
      `/containers/${childId}/share`,
      await buildGrantRequest({
        parentKekState: root.kekState,
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: childKek,
        recipient: bob,
        signer: alice,
      }),
    );
    expect(isContainerRotationResponse(shareRes)).toBe(true);
    await verifyAndAdvancePin(shareRes.transparencyProof, 1);
    childBundle = await accessManifestFromContainerResponse(shareRes);
    childKek = await kekStateFromContainerResponse(shareRes);

    // 3. POST /containers/:containerId/recite
    const reciteRes = await postJson(
      `/containers/${childId}/recite`,
      await buildReciteRequest({
        path: [root.bundle, childBundle],
        signer: alice,
      }),
    );
    expect(isContainerReciteResponse(reciteRes)).toBe(true);
    await verifyAndAdvancePin(reciteRes.transparencyProof, 1);
    childBundle = await accessManifestFromContainerResponse(reciteRes);

    // 4. POST /containers/:containerId/rekey
    const rekeyRes = await postJson(
      `/containers/${childId}/rekey`,
      await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: childKek,
        signer: alice,
      }),
    );
    expect(isContainerRotationResponse(rekeyRes)).toBe(true);
    await verifyAndAdvancePin(rekeyRes.transparencyProof, 1);
    childBundle = await accessManifestFromContainerResponse(rekeyRes);
    childKek = await kekStateFromContainerResponse(rekeyRes);

    // 5. POST /containers/:containerId/move (move child under sibling)
    const moveRes = await postJson(
      `/containers/${childId}/move`,
      await buildMoveRequest({
        destinationParent: siblingBundle,
        destinationParentKekState: siblingKek,
        destinationParentPath: [root.bundle, siblingBundle],
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: childKek,
        signer: alice,
      }),
    );
    expect(isContainerRotationResponse(moveRes)).toBe(true);
    await verifyAndAdvancePin(moveRes.transparencyProof, 1);
    childBundle = await accessManifestFromContainerResponse(moveRes);
    childKek = await kekStateFromContainerResponse(moveRes);

    // 6. POST /containers/:containerId/revoke (revoke Bob)
    const revokeRes = await postJson(
      `/containers/${childId}/revoke`,
      await buildRevokeRequest({
        parentKekState: siblingKek,
        previous: childBundle,
        previousContainerPath: [root.bundle, siblingBundle, childBundle],
        previousKekState: childKek,
        revokedUser: bob,
        signer: alice,
      }),
    );
    expect(isContainerRotationResponse(revokeRes)).toBe(true);
    await verifyAndAdvancePin(revokeRes.transparencyProof, 1);
    childBundle = await accessManifestFromContainerResponse(revokeRes);
    childKek = await kekStateFromContainerResponse(revokeRes);

    // 7. GET /containers/:containerId/kek-log proves every returned epoch manifest
    const kekLogRes = await app.request(`/containers/${childId}/kek-log`, {
      headers: transparencyAuthHeaders(
        alice.token,
        pinnedSeen && pinnedWitnessed
          ? knownHeader(provisioned.logId, pinnedSeen, pinnedWitnessed)
          : undefined,
      ),
      method: "GET",
    });
    expect(kekLogRes.status, await kekLogRes.clone().text()).toBe(200);
    const kekLogJson = await kekLogRes.json();
    expect(isContainerKekLogResponse(kekLogJson)).toBe(true);
    expect(kekLogJson.epochs.length).toBeGreaterThanOrEqual(4);
    await verifyAndAdvancePin(
      kekLogJson.transparencyProof,
      kekLogJson.epochs.length,
    );

    // 8. POST /containers/writer-projections/query (with includeMetadataDocument)
    const containerProjJson = await postJson(
      "/containers/writer-projections/query",
      { containerIds: [childId], includeMetadataDocument: true },
    );
    expect(
      isQueryContainerWriterProjectionsWireResponse(containerProjJson),
    ).toBe(true);
    await verifyAndAdvancePin(containerProjJson.transparencyProof, 5);

    // 9. POST /documents/writer-projections/query (with omitted knownCitations
    //    to confirm omitted manifest hashes are still included in the proof).
    const docProjJson = await postJson("/documents/writer-projections/query", {
      documentIds: [childCreated.metadataDocument.id],
      knownCitations: { manifests: [root.bundle.manifestHash] },
    });
    expect(isQueryDocumentWriterProjectionsWireResponse(docProjJson)).toBe(
      true,
    );
    expect(docProjJson.omittedBundles).toContain(root.bundle.manifestHash);
    const docProjBundle = await verifyAndAdvancePin(
      docProjJson.transparencyProof,
      4,
    );
    const expectedRootManifestLeaf = await prepareCanonicalTransparencyLeaf({
      epoch: 1,
      leafKind: "access_manifest_head",
      manifestHash: root.bundle.manifestHash,
      objectId: asVerifiedContainerManifest(root.bundle).state.containerId,
      objectKind: "container",
      organizationId: orgId,
      prevHash: null,
    });
    expect(docProjBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedRootManifestLeaf.leafHash,
    );

    // 10. Group-grant child, then POST /containers/:containerId/delete
    //     (proves BOTH container + torn-down metadata document purge_proof leaves),
    //     then POST /containers/writer-projections/query (includeDeletionProofs).
    const readGroupId = crypto.randomUUID();
    await postJson(
      `/organizations/${orgId}/groups`,
      await createGroupRequest({
        actor: alice,
        groupId: readGroupId,
        includeActorAsAdmin: true,
        name: "DeleteProofReaders",
      }),
    );
    const readGroupPolicy = await loadVerifiedPrincipalPolicy(
      db,
      "group",
      readGroupId,
    );
    const grantedGroup = await signGroupSuccessor({
      actor: alice,
      current: readGroupPolicy,
      grants: [{ accessLevel: "read", containerId: childId }],
    });
    const prevPath = [root.bundle, siblingBundle, childBundle];
    const groupMutation = await submitSuccessor({
      actor: alice,
      containerMutation: await buildManagedGroupGrantMutation({
        accessLevel: "read",
        actor: alice,
        container: {
          bundle: childBundle,
          kekState: childKek,
          plaintextKek: new Uint8Array(32).fill(9),
        },
        parentKekState: siblingKek,
        policy: grantedGroup.policy,
        previousContainerPath: prevPath,
        principalPolicies: await loadPrincipalPoliciesForContainerPaths([
          prevPath,
        ]),
      }),
      groupId: readGroupId,
      organizationId: orgId,
      request: (path, init) => app.request(path, init),
      successor: grantedGroup,
    });
    childBundle = await accessManifestFromContainerResponse(groupMutation);
    const deletePath = [root.bundle, siblingBundle, childBundle];
    const deleteRes = await postJson(
      `/containers/${childId}/delete`,
      await buildContainerDeleteRequest({ path: deletePath, signer: alice }),
    );
    expect(isContainerDeleteResponse(deleteRes)).toBe(true);
    const deleteBundle = await verifyAndAdvancePin(
      deleteRes.transparencyProof,
      2,
    );
    expect(deleteBundle.inclusions).toHaveLength(2);
    const [deleteEventRow] = await db
      .select({ eventHash: accessEvents.eventHash })
      .from(accessEvents)
      .where(
        and(
          eq(accessEvents.objectKind, "container"),
          eq(accessEvents.objectId, childId),
          eq(accessEvents.eventType, "container.delete"),
        ),
      );
    invariant(deleteEventRow, "expected stored container.delete event");
    const expectedContainerPurge = await prepareCanonicalTransparencyLeaf({
      eventHash: deleteEventRow.eventHash,
      leafKind: "purge_proof",
      objectId: childId,
      objectKind: "container",
      organizationId: orgId,
      prevHash: childBundle.manifestHash,
      sourceContainerId: null,
    });
    expect(deleteBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedContainerPurge.leafHash,
    );

    const deletedProjJson = await postJson(
      "/containers/writer-projections/query",
      { containerIds: [childId], includeDeletionProofs: true },
    );
    expect(isQueryContainerWriterProjectionsWireResponse(deletedProjJson)).toBe(
      true,
    );
    const delProjBundle = await verifyAndAdvancePin(
      deletedProjJson.transparencyProof,
      4,
    );
    expect(delProjBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedContainerPurge.leafHash,
    );
  });
});
