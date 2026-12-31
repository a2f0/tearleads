import { expect, test } from "bun:test";
import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  deriveDocumentLinkSetManifest,
  readKeyingCanonicalJson,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  bootstrapOrganizationUsers,
  expectDownloadedBlobSha256,
  loadProjectionAndFirstAttachment,
  withRouteApiClients,
} from "../../../test/helpers/blobs/integrationFixtures";
import {
  buildBindFromProjection,
  stageRouteBlob,
} from "../../../test/helpers/blobs/pureApiBlobOps";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import {
  buildReciteRequest,
  postRecite,
} from "../../../test/helpers/containers/containerRecite";
import {
  createPureApiChild,
  fetchContainerProjection,
  sharePureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import {
  createPureApiDocument,
  fetchDocumentProjection,
  linkPureApiDocument,
} from "../../../test/helpers/documents/pureApiDocumentOps";
import {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
} from "../../../test/helpers/keyingWriterProjectionKit";

test("non-member relink reuses inaccessible recited sibling wrap and serves public path outside authorizing paths", async () => {
  const {
    members: [bob],
    organizationId,
    owner: alice,
    root,
  } = await bootstrapOrganizationUsers(1, { authenticateMembers: true });
  if (!bob) throw new Error("Expected member Bob");

  await withRouteApiClients([alice, bob], async ([aliceApi, bobApi]) => {
    if (!aliceApi || !bobApi) throw new Error("Expected Alice and Bob clients");

    // Tree: root -> C1 (Alice-only), C2 (Bob write), C3 (Bob write)
    const c1Id = await createPureApiChild(alice, root.kekState.containerId);
    const c2Id = await createPureApiChild(alice, root.kekState.containerId);
    const c3Id = await createPureApiChild(alice, root.kekState.containerId);
    for (const containerId of [c2Id, c3Id]) {
      await sharePureApiContainer({
        accessLevel: "write",
        containerId,
        recipient: bob,
        signer: alice,
      });
    }

    // 1. Alice creates D1 in C1 and links D1 -> C2.
    const doc = await createPureApiDocument({
      containerId: c1Id,
      owner: alice,
    });
    await linkPureApiDocument({
      documentId: doc.documentId,
      owner: alice,
      targetContainerId: c2Id,
    });

    // 2. Alice stages and binds attachment B to D1 (linked to {C1, C2}).
    const staged = await stageRouteBlob({
      apiClient: aliceApi,
      organizationId,
    });
    const aliceDocProj = await fetchDocumentProjection(alice, doc.documentId);
    const { request: bindReq } = await buildBindFromProjection({
      blobId: staged.blobId,
      owner: alice,
      projection: aliceDocProj,
      slotId: "shared-file",
      stagedBlob: staged,
    });
    expect(
      await aliceApi.bindBlobAttachment(staged.blobId, bindReq),
    ).not.toBeNull();
    await expectDownloadedBlobSha256(bobApi, staged.blobId, staged.sha256);

    // 3. Alice recites Alice-only C1: C1_M1 -> C1_M2 (same KEK epoch).
    const c1ProjBefore = await fetchContainerProjection(alice, c1Id);
    const reciteRes = await postRecite(
      c1Id,
      alice,
      await buildReciteRequest({
        path: [...c1ProjBefore.path],
        signer: alice,
      }),
    );
    expect(reciteRes.status).toBe(200);
    const { manifestHead } = (await reciteRes.json()) as {
      manifestHead: { manifestHash: string };
    };
    const c1ManifestHash2 = manifestHead.manifestHash;
    expect(c1ManifestHash2).not.toBe(c1ProjBefore.bundle.manifestHash);

    // 4. Bob links D1 -> C3, reusing C1's retained wrap under C1_M2 and
    //    wrapping B for C3.
    const { binding: bindingBefore, projection: bobProjBefore } =
      await loadProjectionAndFirstAttachment(bobApi, doc.documentId);
    const c2Proj = await fetchContainerProjection(bob, c2Id);
    const c3Proj = await fetchContainerProjection(bob, c3Id);

    const prevC1Wrap = bindingBefore.contentKeyBundle.targets.find(
      (t) => t.containerId === c1Id,
    );
    const prevC2Wrap = bindingBefore.contentKeyBundle.targets.find(
      (t) => t.containerId === c2Id,
    );
    if (!prevC1Wrap || !prevC2Wrap) throw new Error("Expected C1 & C2 wraps");
    const bobLinkBody = {
      blobRewraps: [
        {
          blobId: staged.blobId,
          contentKeyEpoch: 1,
          targets: [
            {
              ...prevC1Wrap,
              containerManifestHash: c1ManifestHash2,
              wrappingMetadata: readKeyingCanonicalJson(
                prevC1Wrap.wrappingMetadata,
                "c1 wrap",
              ),
            },
            {
              ...prevC2Wrap,
              wrappingMetadata: readKeyingCanonicalJson(
                prevC2Wrap.wrappingMetadata,
                "c2 wrap",
              ),
            },
            {
              ...prevC2Wrap,
              containerId: c3Id,
              containerKeyEpoch: c3Proj.kekState.containerKeyEpoch,
              containerKeyEpochId: c3Proj.kekState.containerKeyEpochId,
              containerManifestHash: c3Proj.bundle.manifestHash,
              ...contentKeyEnvelopeFixture("Blob", `bob-c3:${staged.blobId}`),
            },
          ],
        },
      ],
      containerId: c3Id,
      containerManifestHash: c3Proj.bundle.manifestHash,
      eventType: "document.link" as const,
    };
    const prevDocManifest =
      bobProjBefore.documentManifest as unknown as VerifiedDocumentLinkSetManifest;
    const bobLinkEvent = await createSignedAccessEvent({
      body: bobLinkBody,
      dependencyManifestHashes: [
        ...new Set([
          ...c2Proj.path.map((b) => b.manifestHash),
          ...c3Proj.path.map((b) => b.manifestHash),
        ]),
      ],
      objectId: doc.documentId,
      objectKind: "document",
      organizationId,
      previousManifestHash: prevDocManifest.manifestHash,
      signer: bob,
    });
    const nextDocManifest = await deriveDocumentLinkSetManifest({
      documentId: doc.documentId,
      epoch: prevDocManifest.state.epoch + 1,
      eventHash: bobLinkEvent.eventHash,
      linkedContainerIds: [c1Id, c2Id, c3Id],
      organizationId,
      previousManifestHash: prevDocManifest.manifestHash,
      version: 1,
    });
    const nextDocManifestHash =
      await computeAccessManifestHash(nextDocManifest);
    const nextDocTargets = [
      ...bobProjBefore.documentKekTargets.targets.map((t) => ({
        containerId: String(Reflect.get(t, "containerId")),
        containerKeyEpoch: Number(Reflect.get(t, "containerKeyEpoch")),
        containerKeyEpochId: String(Reflect.get(t, "containerKeyEpochId")),
        containerManifestHash:
          String(Reflect.get(t, "containerId")) === c1Id
            ? c1ManifestHash2
            : String(Reflect.get(t, "containerManifestHash")),
      })),
      {
        containerId: c3Id,
        containerKeyEpoch: c3Proj.kekState.containerKeyEpoch,
        containerKeyEpochId: c3Proj.kekState.containerKeyEpochId,
        containerManifestHash: c3Proj.bundle.manifestHash,
      },
    ];
    const nextDocTargetHash =
      await computeDocumentContentKeyTargetHash(nextDocTargets);
    const bobC2DocWrap = bobProjBefore.contentKeyBundle.targets.find(
      (t) => t.containerId === c2Id,
    );
    if (!bobC2DocWrap) throw new Error("Expected C2 doc wrap");
    const linkRes = await postJson({
      path: `/documents/${doc.documentId}/link`,
      request: {
        authorizingContainerPathRefs: [
          c2Proj.path.map((b) => ({
            containerId: asVerifiedContainerManifest(b).state.containerId,
            manifestHash: b.manifestHash,
          })),
        ],
        body: bobLinkBody,
        contentKeyBundle: {
          contentKeyCommitment:
            bobProjBefore.contentKeyBundle.contentKeyCommitment,
          contentKeyEpoch: bobProjBefore.contentKeyBundle.contentKeyEpoch,
          linkSetManifestHash: nextDocManifestHash,
          targetHash: nextDocTargetHash,
          targets: [
            ...bobProjBefore.contentKeyBundle.targets.map((t) =>
              t.containerId === c1Id
                ? { ...t, containerManifestHash: c1ManifestHash2 }
                : t,
            ),
            {
              ...bobC2DocWrap,
              containerId: c3Id,
              containerKeyEpoch: c3Proj.kekState.containerKeyEpoch,
              containerKeyEpochId: c3Proj.kekState.containerKeyEpochId,
              containerManifestHash: c3Proj.bundle.manifestHash,
            },
          ],
        },
        event: bobLinkEvent.event,
        expectedManifestHash: nextDocManifestHash,
        targetContainerPathRefs: c3Proj.path.map((b) => ({
          containerId: asVerifiedContainerManifest(b).state.containerId,
          manifestHash: b.manifestHash,
        })),
      },
      token: bob.token,
    });
    expect(linkRes.status, await linkRes.clone().text()).toBe(200);

    // 5. Bob fetches fresh projection + attachments; C1 stays outside Bob's
    //    authorizing paths while C1_M2 is exposed in linkedContainerPublicPaths.
    const { binding: bindingAfter, projection: bobProjAfter } =
      await loadProjectionAndFirstAttachment(bobApi, doc.documentId);
    expect(
      bobProjAfter.authorizingContainerPaths.map((p) => p.containerId),
    ).not.toContain(c1Id);
    expect(
      bobProjAfter.linkedContainerPublicPaths?.map(
        (p) => p.path.at(-1)?.manifestHash,
      ),
    ).toContain(c1ManifestHash2);
    expect(
      bindingAfter.contentKeyBundle.targets.find((t) => t.containerId === c1Id)
        ?.containerManifestHash,
    ).toBe(c1ManifestHash2);
    expect(
      bindingAfter.contentKeyBundle.targets.map((t) => t.containerId).sort(),
    ).toEqual([c1Id, c2Id, c3Id].sort());
  });
}, 30_000);
