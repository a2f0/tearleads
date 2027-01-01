import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessEvents } from "@tearleads/api-shared/schema";
import {
  isContainerDeleteResponse,
  isContainerKekLogResponse,
  isContainerReciteResponse,
  isContainerRotationResponse,
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import { buildContainerDeleteRequest } from "../../../test/helpers/containers/containerDelete";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../test/helpers/containers/containerMutationRotations";
import { buildReciteRequest } from "../../../test/helpers/containers/containerRecite";
import { buildGrantRequest } from "../../../test/helpers/containers/containerShareRequests";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { registerActorInTransparencyLog } from "../../../test/helpers/transparencyProofFixtures";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  createChildContainerWithMetadata,
  grantReadGroupToContainer,
  setupPinnedTransparencyActor,
} from "./transparencyRoute.testFixtures";

describe("Gate 3 Slice 6a container and writer-projection proof envelopes", () => {
  test("all 8 container routes and both writer-projection queries serve Rust-verified proofs", async () => {
    const { alice, app, getJson, orgId, postJson, root, verifyAndAdvancePin } =
      await setupPinnedTransparencyActor("s6a-containers", 0x85);
    const bob = await registerActorInTransparencyLog(app);

    // 1. POST /containers/with-metadata-document (child + sibling destination)
    const child = await createChildContainerWithMetadata({
      actor: alice,
      postJson,
      root,
      verifyAndAdvancePin,
    });
    const sibling = await createChildContainerWithMetadata({
      actor: alice,
      postJson,
      root,
      verifyAndAdvancePin,
    });
    let childBundle = child.bundle;
    let childKek = child.kek;

    const applyRotationStep = async (path: string, body: unknown) => {
      const json = await postJson(path, body);
      expect(isContainerRotationResponse(json)).toBe(true);
      await verifyAndAdvancePin(json.transparencyProof, 1);
      childBundle = await accessManifestFromContainerResponse(json);
      childKek = await kekStateFromContainerResponse(json);
    };

    // 2-6. share -> recite -> rekey -> move -> revoke
    await addMemberGroupUser({
      actor: alice,
      memberUserId: bob.userId,
      organizationId: orgId,
      request: (path, init) => app.request(path, init),
    });
    await applyRotationStep(
      `/containers/${child.containerId}/share`,
      await buildGrantRequest({
        parentKekState: root.kekState,
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: childKek,
        recipient: bob,
        signer: alice,
      }),
    );

    const reciteRes = await postJson(
      `/containers/${child.containerId}/recite`,
      await buildReciteRequest({
        path: [root.bundle, childBundle],
        signer: alice,
      }),
    );
    expect(isContainerReciteResponse(reciteRes)).toBe(true);
    await verifyAndAdvancePin(reciteRes.transparencyProof, 1);
    childBundle = await accessManifestFromContainerResponse(reciteRes);

    await applyRotationStep(
      `/containers/${child.containerId}/rekey`,
      await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: childKek,
        signer: alice,
      }),
    );
    await applyRotationStep(
      `/containers/${child.containerId}/move`,
      await buildMoveRequest({
        destinationParent: sibling.bundle,
        destinationParentKekState: sibling.kek,
        destinationParentPath: [root.bundle, sibling.bundle],
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: childKek,
        signer: alice,
      }),
    );
    await applyRotationStep(
      `/containers/${child.containerId}/revoke`,
      await buildRevokeRequest({
        parentKekState: sibling.kek,
        previous: childBundle,
        previousContainerPath: [root.bundle, sibling.bundle, childBundle],
        previousKekState: childKek,
        revokedUser: bob,
        signer: alice,
      }),
    );

    // 7. GET /containers/:containerId/kek-log
    const kekLogJson = await getJson(
      `/containers/${child.containerId}/kek-log`,
    );
    expect(isContainerKekLogResponse(kekLogJson)).toBe(true);
    expect(kekLogJson.epochs.length).toBeGreaterThanOrEqual(4);
    await verifyAndAdvancePin(
      kekLogJson.transparencyProof,
      kekLogJson.epochs.length,
    );

    // 8. POST /containers/writer-projections/query (with includeMetadataDocument)
    const containerProjJson = await postJson(
      "/containers/writer-projections/query",
      { containerIds: [child.containerId], includeMetadataDocument: true },
    );
    expect(
      isQueryContainerWriterProjectionsWireResponse(containerProjJson),
    ).toBe(true);
    await verifyAndAdvancePin(containerProjJson.transparencyProof, 5);

    // 9. POST /documents/writer-projections/query (including omitted knownCitations)
    const docProjJson = await postJson("/documents/writer-projections/query", {
      documentIds: [child.metadataDocumentId],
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
    const expectedRootLeaf = await prepareCanonicalTransparencyLeaf({
      epoch: 1,
      leafKind: "access_manifest_head",
      manifestHash: root.bundle.manifestHash,
      objectId: asVerifiedContainerManifest(root.bundle).state.containerId,
      objectKind: "container",
      organizationId: orgId,
      prevHash: null,
    });
    expect(docProjBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedRootLeaf.leafHash,
    );

    // 10. Group-grant child, then POST /containers/:containerId/delete
    //     (proves BOTH container + torn-down metadata document purge_proof leaves),
    //     then POST /containers/writer-projections/query (includeDeletionProofs).
    const { mutationResponse: groupMutation } = await grantReadGroupToContainer(
      {
        actor: alice,
        app,
        container: {
          bundle: childBundle,
          containerId: child.containerId,
          kek: childKek,
        },
        groupName: "DeleteProofReaders",
        organizationId: orgId,
        parentKekState: sibling.kek,
        plaintextKekFill: 9,
        postGroup: postJson,
        previousContainerPath: [root.bundle, sibling.bundle, childBundle],
      },
    );
    childBundle = await accessManifestFromContainerResponse(groupMutation);
    const deleteRes = await postJson(
      `/containers/${child.containerId}/delete`,
      await buildContainerDeleteRequest({
        path: [root.bundle, sibling.bundle, childBundle],
        signer: alice,
      }),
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
          eq(accessEvents.objectId, child.containerId),
          eq(accessEvents.eventType, "container.delete"),
        ),
      );
    invariant(deleteEventRow, "expected stored container.delete event");
    const expectedPurge = await prepareCanonicalTransparencyLeaf({
      eventHash: deleteEventRow.eventHash,
      leafKind: "purge_proof",
      objectId: child.containerId,
      objectKind: "container",
      organizationId: orgId,
      prevHash: childBundle.manifestHash,
      sourceContainerId: null,
    });
    expect(deleteBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedPurge.leafHash,
    );

    const deletedProjJson = await postJson(
      "/containers/writer-projections/query",
      { containerIds: [child.containerId], includeDeletionProofs: true },
    );
    expect(isQueryContainerWriterProjectionsWireResponse(deletedProjJson)).toBe(
      true,
    );
    const delProjBundle = await verifyAndAdvancePin(
      deletedProjJson.transparencyProof,
      4,
    );
    expect(delProjBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedPurge.leafHash,
    );
  });
});
