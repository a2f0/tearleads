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
} from "../../../test/helpers/containers/containerCreateRequests";
import { buildContainerDeleteRequest } from "../../../test/helpers/containers/containerDelete";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
  loadPrincipalPoliciesForContainerPaths,
} from "../../../test/helpers/containers/containerMutationRotations";
import { buildReciteRequest } from "../../../test/helpers/containers/containerRecite";
import { buildGrantRequest } from "../../../test/helpers/containers/containerShareRequests";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principals/principalPolicy";
import {
  buildManagedGroupGrantMutation,
  signGroupSuccessor,
  submitSuccessor,
} from "../../../test/helpers/principals/rotatedReadGroupGrant";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";

type PinnedCheckpoint = { readonly root: string; readonly size: number };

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
    const pinnedHeaders = (jsonBody: boolean) =>
      transparencyAuthHeaders(
        alice.token,
        pinnedSeen && pinnedWitnessed
          ? {
              [provisioned.logId]: {
                seenTreeSize: pinnedSeen.size,
                witnessedTreeSize: pinnedWitnessed.size,
              },
            }
          : undefined,
        jsonBody,
      );
    const postJson = async (path: string, body: unknown) => {
      const res = await app.request(path, {
        body: JSON.stringify(body),
        headers: pinnedHeaders(true),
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
    const createLoggedChild = async () => {
      const containerId = crypto.randomUUID();
      const created = await postJson(
        "/containers/with-metadata-document",
        await withMetadataDocumentForCreate({
          container: await buildCreateRequest({
            containerId,
            parent: root.bundle,
            parentKekState: root.kekState,
            signer: alice,
          }),
          parent: root.bundle,
          signer: alice,
        }),
      );
      expect(isContainerCreateWithMetadataDocumentResponse(created)).toBe(true);
      await verifyAndAdvancePin(created.transparencyProof, 3);
      return {
        bundle: await accessManifestFromContainerResponse(created.container),
        containerId,
        kek: await kekStateFromContainerResponse(created.container),
        metadataDocumentId: created.metadataDocument.id as string,
      };
    };

    // 1. POST /containers/with-metadata-document (child + sibling destination)
    const child = await createLoggedChild();
    const sibling = await createLoggedChild();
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
    const kekLogRes = await app.request(
      `/containers/${child.containerId}/kek-log`,
      { headers: pinnedHeaders(false), method: "GET" },
    );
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
      grants: [{ accessLevel: "read", containerId: child.containerId }],
    });
    const prevPath = [root.bundle, sibling.bundle, childBundle];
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
        parentKekState: sibling.kek,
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
