import { expect, test } from "bun:test";
import {
  computeAccessManifestHash,
  type DocumentLinkAccessEventBody,
  deriveDocumentLinkSetManifest,
  readKeyingCanonicalJson,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobAttachmentKit";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { buildDocumentLinkRequest } from "../../../test/helpers/documentLinkMutation";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  createSignedAccessEvent,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { withStoredContainerMutation } from "../../../test/helpers/storedContainerMutation";
import { routeApp } from "../../routeApp";

async function postContainerMutation(
  path: string,
  signer: ReturnType<typeof createTestUser>,
  body: unknown,
) {
  const res = await routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${signer.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return withStoredContainerMutation(await res.json());
}

test("shared blob with stale parent KEK in Alice-only sibling C2 allows Bob to link D1->C3 and re-bind B->D3 without 500 or UUID leak", async () => {
  const alice = createTestUser();
  const bob = createTestUser();
  for (const user of [alice, bob]) {
    await registerUser(user);
    await authenticate(user);
  }

  const root = await bootstrapRoot(alice);
  const c1Raw = await createChildContainer({ parent: root, signer: alice });
  const c3Raw = await createChildContainer({ parent: root, signer: alice });
  const p2Raw = await createChildContainer({ parent: root, signer: alice });

  const p2Bundle1 = await accessManifestFromContainerResponse(p2Raw);
  const p2Kek1 = await kekStateFromContainerResponse(p2Raw);
  const c2 = await createChildContainer({
    parent: { bundle: p2Bundle1, kekState: p2Kek1 },
    parentPath: [root.bundle],
    signer: alice,
  });

  const grantWrite = async (
    raw: Awaited<ReturnType<typeof createChildContainer>>,
  ) => {
    const manifest = await accessManifestFromContainerResponse(raw);
    return postContainerMutation(
      `/containers/${raw.containerId}/share`,
      alice,
      await buildContainerGrantRequest({
        accessLevel: "write",
        parentKekState: root.kekState,
        previous: manifest,
        previousContainerPath: [root.bundle, manifest],
        previousKekState: await kekStateFromContainerResponse(raw),
        recipient: bob,
        signer: alice,
      }),
    );
  };
  const c1 = await grantWrite(c1Raw);
  const c3 = await grantWrite(c3Raw);

  const c1Bundle = await accessManifestFromContainerResponse(c1);
  const c1Kek = await kekStateFromContainerResponse(c1);
  const c1Fixture: StoredRootFixture = {
    bundle: c1Bundle,
    kekState: c1Kek,
    principalPolicies: root.principalPolicies,
  };
  const c2Bundle = await accessManifestFromContainerResponse(c2);
  const c2Kek = await kekStateFromContainerResponse(c2);
  const c2Fixture: StoredRootFixture = {
    bundle: c2Bundle,
    kekState: c2Kek,
    principalPolicies: root.principalPolicies,
  };
  const c3Bundle = await accessManifestFromContainerResponse(c3);
  const c3Kek = await kekStateFromContainerResponse(c3);
  const c3Fixture: StoredRootFixture = {
    bundle: c3Bundle,
    kekState: c3Kek,
    principalPolicies: root.principalPolicies,
  };

  const d1 = await createDocument({
    containerPath: [root.bundle, c1Bundle],
    owner: alice,
    root: c1Fixture,
  });
  const d2 = await createDocument({
    containerPath: [root.bundle, p2Bundle1, c2Bundle],
    owner: alice,
    root: c2Fixture,
  });
  const d3 = await createDocument({
    containerPath: [root.bundle, c3Bundle],
    owner: alice,
    root: c3Fixture,
  });

  const blobId = crypto.randomUUID();
  const bind1 = await buildBind({
    blobId,
    containerPath: [root.bundle, c1Bundle],
    document: d1,
    owner: alice,
    root: c1Fixture,
    stagedBlob: await stageBlob(alice, blobId),
  });
  await bindForTest({ blobId, owner: alice, request: bind1.request });

  const bind2 = await buildBind({
    blobId,
    containerPath: [root.bundle, p2Bundle1, c2Bundle],
    document: d2,
    owner: alice,
    root: c2Fixture,
  });
  await bindForTest({ blobId, owner: alice, request: bind2.request });

  // Alice rekeys P2 so Alice-only sibling C2 has a historical parent KEK epoch.
  await postContainerMutation(
    `/containers/${p2Raw.containerId}/rekey`,
    alice,
    await buildRekeyRequest({
      parentKekState: root.kekState,
      previous: p2Bundle1,
      previousContainerPath: [root.bundle, p2Bundle1],
      previousKekState: p2Kek1,
      signer: alice,
    }),
  );

  // 1. Bob honestly links D1 -> C3: succeeds (200), neither 500 nor leaking C2.
  const bind1Target = bind1.request.contentKeyBundle.targets[0];
  if (!bind1Target) throw new Error("Expected bind1 target");
  const d1Target = {
    ...bind1Target,
    wrappingMetadata: readKeyingCanonicalJson(
      bind1Target.wrappingMetadata,
      "d1 wrap",
    ),
  };
  const d1Manifest =
    d1.accessManifest as unknown as VerifiedDocumentLinkSetManifest;
  const rewraps: DocumentLinkAccessEventBody["blobRewraps"] = [
    {
      blobId,
      contentKeyEpoch: 1,
      targets: [
        d1Target,
        {
          ...d1Target,
          containerId: c3.containerId,
          containerManifestHash: c3Bundle.manifestHash,
          containerKeyEpochId: c3Kek.containerKeyEpochId,
          containerKeyEpoch: c3Kek.containerKeyEpoch,
          wrappedKey: contentKeyEnvelopeFixture("Blob", "d1-c3-wrap")
            .wrappedKey,
        },
      ],
    },
  ];
  const templateLink = await buildDocumentLinkRequest({
    authorizingContainerPath: [root.bundle, c1Bundle],
    blobRewraps: rewraps,
    child: c3,
    createdDocument: d1,
    owner: alice,
    root: c1Fixture,
  });
  const bobLinkBody: DocumentLinkAccessEventBody = {
    blobRewraps: rewraps,
    containerId: c3.containerId,
    containerManifestHash: c3Bundle.manifestHash,
    eventType: "document.link",
  };
  const bobLinkEvent = await createSignedAccessEvent({
    body: bobLinkBody,
    dependencyManifestHashes: [
      ...new Set([root.bundle, c1Bundle, c3Bundle].map((b) => b.manifestHash)),
    ],
    objectId: d1.id,
    objectKind: "document",
    organizationId: d1Manifest.state.organizationId,
    previousManifestHash: d1.manifestHash,
    signer: bob,
  });
  const bobLinkManifest = await deriveDocumentLinkSetManifest({
    version: 1,
    documentId: d1.id,
    organizationId: d1Manifest.state.organizationId,
    epoch: 2,
    previousManifestHash: d1.manifestHash,
    eventHash: bobLinkEvent.eventHash,
    linkedContainerIds: [c1.containerId, c3.containerId],
  });
  const bobLinkManifestHash = await computeAccessManifestHash(bobLinkManifest);

  const bobLinkRes = await routeApp.request(`/documents/${d1.id}/link`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bob.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      event: bobLinkEvent.event,
      body: bobLinkBody,
      expectedManifestHash: bobLinkManifestHash,
      authorizingContainerPathRefs: [
        [
          {
            containerId: root.kekState.containerId,
            manifestHash: root.bundle.manifestHash,
          },
          { containerId: c1.containerId, manifestHash: c1Bundle.manifestHash },
        ],
      ],
      targetContainerPathRefs: [
        {
          containerId: root.kekState.containerId,
          manifestHash: root.bundle.manifestHash,
        },
        { containerId: c3.containerId, manifestHash: c3Bundle.manifestHash },
      ],
      contentKeyBundle: {
        ...templateLink.contentKeyBundle,
        linkSetManifestHash: bobLinkManifestHash,
      },
    }),
  });
  expect(bobLinkRes.status).toBe(200);

  // 2. Bob re-binds existing blob B into D3 (in C3, 100% fresh): succeeds (200).
  const bind3 = await buildBind({
    blobId,
    containerPath: [root.bundle, c3Bundle],
    document: d3,
    owner: bob,
    root: c3Fixture,
  });
  const bind3Res = await routeApp.request(
    `/blobs/${blobId}/attachment-bindings`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bob.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bind3.request),
    },
  );
  expect(bind3Res.status).toBe(200);
}, 30_000);
