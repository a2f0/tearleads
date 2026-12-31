import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifests,
  containerKeyEpochs,
} from "@tearleads/api-shared/schema";
import {
  computeAccessManifestHash,
  type DocumentLinkAccessEventBody,
  deriveDocumentLinkSetManifest,
  readKeyingCanonicalJson,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import { buildRekeyRequest } from "../../../test/helpers/containers/containerMutationRotations";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { buildDocumentLinkRequest } from "../../../test/helpers/documents/documentLinkMutation";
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
import { routeApp } from "../../routeApp";

async function postAuthedJson(
  path: string,
  signer: ReturnType<typeof createTestUser>,
  body: unknown,
) {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${signer.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function postContainerMutation(
  path: string,
  signer: ReturnType<typeof createTestUser>,
  body: unknown,
) {
  const res = await postAuthedJson(path, signer, body);
  expect(res.status).toBe(200);
  return withStoredContainerMutation(await res.json());
}

function toPathRefs(root: StoredRootFixture, leafId: string, leafHash: string) {
  return [
    {
      containerId: root.kekState.containerId,
      manifestHash: root.bundle.manifestHash,
    },
    { containerId: leafId, manifestHash: leafHash },
  ];
}

async function postBobLink(input: {
  readonly alice: ReturnType<typeof createTestUser>;
  readonly bob: ReturnType<typeof createTestUser>;
  readonly c1Bundle: Awaited<
    ReturnType<typeof accessManifestFromContainerResponse>
  >;
  readonly c1Fixture: StoredRootFixture;
  readonly doc: Awaited<ReturnType<typeof createDocument>>;
  readonly epoch: number;
  readonly linkedContainerIds: string[];
  readonly organizationId: string;
  readonly previousManifestHash: string;
  readonly rewraps: DocumentLinkAccessEventBody["blobRewraps"];
  readonly root: StoredRootFixture;
  readonly target: Awaited<ReturnType<typeof createChildContainer>>;
  readonly targetBundle: Awaited<
    ReturnType<typeof accessManifestFromContainerResponse>
  >;
}) {
  const templateLink = await buildDocumentLinkRequest({
    authorizingContainerPath: [input.root.bundle, input.c1Bundle],
    blobRewraps: input.rewraps,
    child: input.target,
    createdDocument: input.doc,
    owner: input.alice,
    root: input.c1Fixture,
  });
  const body: DocumentLinkAccessEventBody = {
    blobRewraps: input.rewraps,
    containerId: input.target.containerId,
    containerManifestHash: input.targetBundle.manifestHash,
    eventType: "document.link",
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [
      ...new Set(
        [input.root.bundle, input.c1Bundle, input.targetBundle].map(
          (b) => b.manifestHash,
        ),
      ),
    ],
    objectId: input.doc.id,
    objectKind: "document",
    organizationId: input.organizationId,
    previousManifestHash: input.previousManifestHash,
    signer: input.bob,
  });
  const manifest = await deriveDocumentLinkSetManifest({
    version: 1,
    documentId: input.doc.id,
    organizationId: input.organizationId,
    epoch: input.epoch,
    previousManifestHash: input.previousManifestHash,
    eventHash: event.eventHash,
    linkedContainerIds: input.linkedContainerIds,
  });
  const manifestHash = await computeAccessManifestHash(manifest);
  const res = await postAuthedJson(
    `/documents/${input.doc.id}/link`,
    input.bob,
    {
      event: event.event,
      body,
      expectedManifestHash: manifestHash,
      authorizingContainerPathRefs: [
        toPathRefs(
          input.root,
          input.c1Fixture.kekState.containerId,
          input.c1Bundle.manifestHash,
        ),
      ],
      targetContainerPathRefs: toPathRefs(
        input.root,
        input.target.containerId,
        input.targetBundle.manifestHash,
      ),
      contentKeyBundle: {
        ...templateLink.contentKeyBundle,
        linkSetManifestHash: manifestHash,
      },
    },
  );
  return { manifest, manifestHash, res };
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

  const toFixture = async (
    raw: Awaited<ReturnType<typeof createChildContainer>>,
  ): Promise<StoredRootFixture> => ({
    bundle: await accessManifestFromContainerResponse(raw),
    kekState: await kekStateFromContainerResponse(raw),
    principalPolicies: root.principalPolicies,
  });
  const [c1Fixture, c2Fixture, c3Fixture] = await Promise.all(
    [c1, c2, c3].map(toFixture),
  );
  if (!c1Fixture || !c2Fixture || !c3Fixture)
    throw new Error("Expected fixtures");
  const { bundle: c1Bundle } = c1Fixture;
  const { bundle: c2Bundle, kekState: c2Kek } = c2Fixture;
  const { bundle: c3Bundle, kekState: c3Kek } = c3Fixture;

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

  // Bind two shared blobs across D1 (shared) and D2 (Alice-only C2) so Bob's
  // link exercises the multi-blob `prefetchBlobRewraps` path (`blobIds.length > 1`).
  const blobIds = [crypto.randomUUID(), crypto.randomUUID()] as const;
  const d1Binds: Awaited<ReturnType<typeof buildBind>>[] = [];
  for (const [index, currentBlobId] of blobIds.entries()) {
    const b1 = await buildBind({
      blobId: currentBlobId,
      containerPath: [root.bundle, c1Bundle],
      document: d1,
      owner: alice,
      root: c1Fixture,
      slotId: `slot-${index + 1}`,
      stagedBlob: await stageBlob(alice, currentBlobId),
    });
    await bindForTest({
      blobId: currentBlobId,
      owner: alice,
      request: b1.request,
    });
    const b2 = await buildBind({
      blobId: currentBlobId,
      containerPath: [root.bundle, p2Bundle1, c2Bundle],
      document: d2,
      owner: alice,
      root: c2Fixture,
      slotId: `slot-${index + 1}`,
    });
    await bindForTest({
      blobId: currentBlobId,
      owner: alice,
      request: b2.request,
    });
    d1Binds.push(b1);
  }
  const blobId = blobIds[0];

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

  // 1. Bob honestly links D1 -> C3 across both shared blobs (exercising
  //    prefetchBlobRewraps + usablePrefetch): succeeds (200), no 500 or UUID leak.
  const d1Manifest =
    d1.accessManifest as unknown as VerifiedDocumentLinkSetManifest;
  const d1Targets = d1Binds.map((bind, index) => {
    const target = bind.request.contentKeyBundle.targets[0];
    if (!target) throw new Error(`Expected bind[${index}] target`);
    return {
      ...target,
      wrappingMetadata: readKeyingCanonicalJson(
        target.wrappingMetadata,
        `d1 wrap ${index}`,
      ),
    };
  });
  const rewraps: DocumentLinkAccessEventBody["blobRewraps"] = blobIds.map(
    (currentBlobId, index) => {
      const baseTarget = d1Targets[index];
      if (!baseTarget) throw new Error(`Expected d1Targets[${index}]`);
      return {
        blobId: currentBlobId,
        contentKeyEpoch: 1,
        targets: [
          baseTarget,
          {
            ...baseTarget,
            containerId: c3.containerId,
            containerManifestHash: c3Bundle.manifestHash,
            containerKeyEpochId: c3Kek.containerKeyEpochId,
            containerKeyEpoch: c3Kek.containerKeyEpoch,
            wrappedKey: contentKeyEnvelopeFixture("Blob", `d1-c3-wrap-${index}`)
              .wrappedKey,
          },
        ],
      };
    },
  );
  const {
    manifest: bobLinkManifest,
    manifestHash: bobLinkManifestHash,
    res: bobLinkRes,
  } = await postBobLink({
    alice,
    bob,
    c1Bundle,
    c1Fixture,
    doc: d1,
    epoch: 2,
    linkedContainerIds: [c1.containerId, c3.containerId],
    organizationId: d1Manifest.state.organizationId,
    previousManifestHash: d1.manifestHash,
    rewraps,
    root,
    target: c3,
    targetBundle: c3Bundle,
  });
  const assertNoSiblingLeak = (text: string) => {
    expect(text).not.toContain(c2.containerId);
    expect(text).not.toContain(p2Raw.containerId);
  };
  expect(bobLinkRes.status).toBe(200);
  assertNoSiblingLeak(await bobLinkRes.text());

  // 2. Bob re-binds existing blob B into D3 (in C3, 100% fresh): succeeds (200).
  const bind3 = await buildBind({
    blobId,
    containerPath: [root.bundle, c3Bundle],
    document: d3,
    owner: bob,
    root: c3Fixture,
  });
  const bind3Res = await postAuthedJson(
    `/blobs/${blobId}/attachment-bindings`,
    bob,
    bind3.request,
  );
  expect(bind3Res.status).toBe(200);
  assertNoSiblingLeak(await bind3Res.text());

  // 3. Negative: corrupting Alice-only sibling C2's KEK manifest binding turns
  //    into a sanitized 409 (not 500) on Bob's link route without leaking C2/P2.
  const c4Raw = await createChildContainer({ parent: root, signer: alice });
  const c4 = await grantWrite(c4Raw);
  const c4Bundle = await accessManifestFromContainerResponse(c4);
  const c4Kek = await kekStateFromContainerResponse(c4);
  await db
    .update(containerKeyEpochs)
    .set({ createdByManifestHash: "0".repeat(64) })
    .where(eq(containerKeyEpochs.id, c2Kek.containerKeyEpochId));

  const d1AfterLink = {
    ...d1,
    accessManifest: {
      ...d1.accessManifest,
      manifestHash: bobLinkManifestHash,
      state: bobLinkManifest as unknown as Record<string, unknown>,
    },
    contentKeyBundle: {
      ...d1.contentKeyBundle,
      targets: [
        ...d1.contentKeyBundle.targets,
        {
          containerId: c3.containerId,
          containerManifestHash: c3Bundle.manifestHash,
          containerKeyEpochId: c3Kek.containerKeyEpochId,
          containerKeyEpoch: c3Kek.containerKeyEpoch,
          ...contentKeyEnvelopeFixture(
            "Document",
            `document-key:${d1.id}:child`,
          ),
        },
      ],
    },
    documentKekTargets: {
      ...d1.documentKekTargets,
      targets: [
        ...d1.documentKekTargets.targets,
        {
          containerId: c3.containerId,
          containerKeyEpoch: c3Kek.containerKeyEpoch,
          containerKeyEpochId: c3Kek.containerKeyEpochId,
          containerManifestHash: c3Bundle.manifestHash,
        },
      ],
    },
    manifestHash: bobLinkManifestHash,
  };
  const rewrapsC4: DocumentLinkAccessEventBody["blobRewraps"] = blobIds.map(
    (currentBlobId, index) => {
      const priorRewrap = rewraps[index];
      const baseTarget = d1Targets[index];
      if (!priorRewrap || !baseTarget) throw new Error("Expected rewrap");
      return {
        blobId: currentBlobId,
        contentKeyEpoch: 1,
        targets: [
          ...priorRewrap.targets,
          {
            ...baseTarget,
            containerId: c4.containerId,
            containerManifestHash: c4Bundle.manifestHash,
            containerKeyEpochId: c4Kek.containerKeyEpochId,
            containerKeyEpoch: c4Kek.containerKeyEpoch,
            wrappedKey: contentKeyEnvelopeFixture("Blob", `d1-c4-wrap-${index}`)
              .wrappedKey,
          },
        ],
      };
    },
  );
  async function assertSanitized(res: Response, expectedFragment: string) {
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).toContain(expectedFragment);
    assertNoSiblingLeak(text);
  }
  const linkToC4 = () =>
    postBobLink({
      alice,
      bob,
      c1Bundle,
      c1Fixture,
      doc: d1AfterLink,
      epoch: 3,
      linkedContainerIds: [c1.containerId, c3.containerId, c4.containerId],
      organizationId: d1Manifest.state.organizationId,
      previousManifestHash: bobLinkManifestHash,
      rewraps: rewrapsC4,
      root,
      target: c4,
      targetBundle: c4Bundle,
    });
  await assertSanitized((await linkToC4()).res, "KEK epoch is inconsistent");

  // 4. Negative: corrupt sibling C2 on the bind route (lock-plan discovery via
  //    resolveExistingBlobTargetsForLock) MUST also sanitize 409 without leaking C2/P2.
  const corruptBind = await buildBind({
    blobId,
    containerPath: [root.bundle, c3Bundle],
    document: d3,
    owner: bob,
    root: c3Fixture,
    slotId: "corrupt-sibling-bind-slot",
  });
  const bindCorrupt = () =>
    postAuthedJson(
      `/blobs/${blobId}/attachment-bindings`,
      bob,
      corruptBind.request,
    );
  await assertSanitized(await bindCorrupt(), "KEK epoch is inconsistent");

  // 5. Negative: restore C2's KEK row so step 3's corruption is gone, then
  //    introduce a manifest-history cycle in Alice-only sibling C2 inside
  //    loadSameEpochContainerManifestBindingHistories; BOTH link and bind MUST
  //    reach the cycle branch and return sanitized 409 without leaking C2/P2.
  await db
    .update(containerKeyEpochs)
    .set({ createdByManifestHash: c2Bundle.manifestHash })
    .where(eq(containerKeyEpochs.id, c2Kek.containerKeyEpochId));
  const [c2ManifestRow] = await db
    .select({ state: accessManifests.state })
    .from(accessManifests)
    .where(eq(accessManifests.manifestHash, c2Bundle.manifestHash));
  if (!c2ManifestRow) throw new Error("Expected C2 manifest row");
  await db
    .update(accessManifests)
    .set({
      previousManifestHash: c2Bundle.manifestHash,
      state: {
        ...(c2ManifestRow.state as Record<string, unknown>),
        previousManifestHash: c2Bundle.manifestHash,
      },
    })
    .where(eq(accessManifests.manifestHash, c2Bundle.manifestHash));
  await assertSanitized((await linkToC4()).res, "history cycle");
  await assertSanitized(await bindCorrupt(), "history cycle");
}, 30_000);
