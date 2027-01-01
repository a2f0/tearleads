import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobContentKeyEpochs,
  blobContentKeyTargets,
  blobs,
  containerSyncTombstones,
  documentContentKeyEpochs,
  documentContentKeyTargets,
  documents,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import { eq, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import invariant from "invariant";
import { userRecipientKey } from "../../../../test/helpers/containers/containerGrantMutation";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  expectMutationSuccess,
  kekStateFromResponse,
  postMutation,
  shareWithUser,
  test,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import { buildGrantRequest } from "../../../../test/helpers/containers/containerShareRequests";
import { contentKeyEnvelopeFixture } from "../../../../test/helpers/contentKeyEnvelope";
import * as grants from "../../../../test/helpers/organizations/organizationGrantChanges";
import { joinOrg } from "../../../../test/helpers/organizations/organizationMembership";
import { shareWithNewGroup } from "../../../../test/helpers/principals/groupPolicyContainerCommits";
import { registeredUser } from "../../../../test/helpers/registerUser";

interface DownstreamContentKeyRowCounts {
  readonly blobContentKeyEpochs: number;
  readonly blobContentKeyTargets: number;
  readonly documentContentKeyEpochs: number;
  readonly documentContentKeyTargets: number;
}

interface SeededDownstreamContentKeyRows {
  readonly blobId: string;
  readonly documentId: string;
}

async function countEpochsAndTargets(input: {
  readonly epochIdColumn: AnyPgColumn;
  readonly epochTable: PgTable;
  readonly filter: SQL;
  readonly targetEpochIdColumn: AnyPgColumn;
  readonly targetIdColumn: AnyPgColumn;
  readonly targetTable: PgTable;
}): Promise<{ readonly epochs: number; readonly targets: number }> {
  const [epochs, targets] = await Promise.all([
    db
      .select({ id: input.epochIdColumn })
      .from(input.epochTable)
      .where(input.filter),
    db
      .select({ id: input.targetIdColumn })
      .from(input.targetTable)
      .innerJoin(
        input.epochTable,
        eq(input.targetEpochIdColumn, input.epochIdColumn),
      )
      .where(input.filter),
  ]);
  return { epochs: epochs.length, targets: targets.length };
}

async function countDownstreamContentKeyRows(
  seeded: SeededDownstreamContentKeyRows,
): Promise<DownstreamContentKeyRowCounts> {
  const [blobCounts, documentCounts] = await Promise.all([
    countEpochsAndTargets({
      epochIdColumn: blobContentKeyEpochs.id,
      epochTable: blobContentKeyEpochs,
      filter: eq(blobContentKeyEpochs.blobId, seeded.blobId),
      targetEpochIdColumn: blobContentKeyTargets.blobContentKeyEpochId,
      targetIdColumn: blobContentKeyTargets.id,
      targetTable: blobContentKeyTargets,
    }),
    countEpochsAndTargets({
      epochIdColumn: documentContentKeyEpochs.id,
      epochTable: documentContentKeyEpochs,
      filter: eq(documentContentKeyEpochs.documentId, seeded.documentId),
      targetEpochIdColumn: documentContentKeyTargets.documentContentKeyEpochId,
      targetIdColumn: documentContentKeyTargets.id,
      targetTable: documentContentKeyTargets,
    }),
  ]);

  return {
    blobContentKeyEpochs: blobCounts.epochs,
    blobContentKeyTargets: blobCounts.targets,
    documentContentKeyEpochs: documentCounts.epochs,
    documentContentKeyTargets: documentCounts.targets,
  };
}

async function seedDownstreamContentKeyRows(input: {
  readonly containerId: string;
  readonly containerKeyEpoch: number;
  readonly containerKeyEpochId: string;
  readonly containerManifestHash: string;
  readonly owner: TestUser;
}): Promise<SeededDownstreamContentKeyRows> {
  const documentId = crypto.randomUUID();
  const documentLinkSetManifestHash = `document-link-set:${documentId}`;
  await db.insert(documents).values({
    id: documentId,
    createdByFingerprint: input.owner.fingerprint,
  });
  const [documentContentKeyEpoch] = await db
    .insert(documentContentKeyEpochs)
    .values({
      bundleHash: "b".repeat(64),
      documentId,
      contentKeyCommitment: "c".repeat(64),
      contentKeyEpoch: 1,
      linkSetManifestHash: documentLinkSetManifestHash,
      signedBundle: {
        authorizingManifestHashes: [input.containerManifestHash],
        contentKeyCommitment: "c".repeat(64),
        contentKeyEpoch: 1,
        documentId,
        linkSetManifestHash: "a".repeat(64),
        openingContainerManifestHashes: [input.containerManifestHash],
        organizationId: "organization-1",
        predecessorBridgeHash: null,
        sealedKeyringHash: null,
        signature: "A".repeat(16),
        signedAt: "2026-12-04T00:00:00.000Z",
        signerDeviceId: "test-device",
        signerKeyFingerprint: input.owner.fingerprint,
        signerUserId: input.owner.userId,
        version: 1,
      },
      targetHash: `document-targets:${documentId}`,
    })
    .returning({ id: documentContentKeyEpochs.id });
  invariant(
    documentContentKeyEpoch,
    "expected seeded document content key epoch",
  );
  await db.insert(documentContentKeyTargets).values({
    documentContentKeyEpochId: documentContentKeyEpoch.id,
    containerId: input.containerId,
    containerManifestHash: input.containerManifestHash,
    containerKeyEpochId: input.containerKeyEpochId,
    containerKeyEpoch: input.containerKeyEpoch,
    ...contentKeyEnvelopeFixture(
      "Document",
      `wrapped-document-key:${documentId}`,
    ),
  });

  const blobId = crypto.randomUUID();
  const bindingId = crypto.randomUUID();
  await db.insert(blobs).values({
    id: blobId,
    storageKey: `blob:${blobId}`,
    sha256: `sha256:${blobId}`,
    byteLength: 20,
  });
  await db.insert(attachmentBindings).values({
    id: bindingId,
    documentId,
    slotId: "seeded-slot",
    blobId,
    documentManifestHash: documentLinkSetManifestHash,
  });

  const [blobContentKeyEpoch] = await db
    .insert(blobContentKeyEpochs)
    .values({
      blobId,
      contentKeyEpoch: 1,
      targetHash: `blob-targets:${blobId}`,
    })
    .returning({ id: blobContentKeyEpochs.id });
  invariant(blobContentKeyEpoch, "expected seeded blob content key epoch");
  await db.insert(blobContentKeyTargets).values({
    blobContentKeyEpochId: blobContentKeyEpoch.id,
    bundleTargetHash: `blob-targets:${blobId}`,
    bindingId,
    documentId,
    containerId: input.containerId,
    containerManifestHash: input.containerManifestHash,
    containerKeyEpochId: input.containerKeyEpochId,
    containerKeyEpoch: input.containerKeyEpoch,
    ...contentKeyEnvelopeFixture("Blob", `wrapped-blob-key:${blobId}`),
  });

  return {
    blobId,
    documentId,
  };
}

function buildChildShareRequest(input: {
  readonly child: Awaited<ReturnType<typeof arrangeRootChild>>["child"];
  readonly recipient: TestUser;
  readonly root: Awaited<ReturnType<typeof arrangeRootChild>>["root"];
  readonly signer: TestUser;
}) {
  const childBundle = accessManifestFromResponse(input.child);
  return buildGrantRequest({
    parentKekState: input.root.kekState,
    previous: childBundle,
    previousContainerPath: [input.root.bundle, childBundle],
    previousKekState: kekStateFromResponse(input.child),
    recipient: input.recipient,
    signer: input.signer,
  });
}

test("POST /containers/:containerId/share rejects grants signed without admin access", async () => {
  const { child: created, owner, recipient, root } = await arrangeRootChild();
  const intruder = await registeredUser();
  await joinOrg(created.organizationId, owner, recipient);
  const request = await buildChildShareRequest({
    child: created,
    recipient,
    root,
    signer: intruder,
  });

  const response = await postMutation({
    path: `/containers/${created.containerId}/share`,
    request,
    token: intruder.token,
  });

  expect(response.status).toBe(403);
});

test("POST /containers/:containerId/share stores signed grants", async () => {
  const { child: created, owner, recipient, root } = await arrangeRootChild();
  const request = await buildChildShareRequest({
    child: created,
    recipient,
    root,
    signer: owner,
  });
  const grantDelta = await grants.trackDelta(
    created.organizationId,
    owner.token,
  );
  const shared = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${created.containerId}/share`,
      request,
      token: owner.token,
    }),
  );
  await grantDelta.expectReplacement(created.containerId);

  expect(shared.manifestHead.epoch).toBe(2);
  expect(shared.containerKek.containerKeyEpochId).toBe(
    created.containerKek.containerKeyEpochId,
  );
  expect(shared.containerKek.recipientTargets).toEqual([
    {
      recipientKind: "container",
      recipientId: root.kekState.containerId,
      recipientKeyEpochId: root.kekState.containerKeyEpochId,
      recipientKeyFingerprint: root.kekState.keyEpochHash,
    },
    {
      recipientKind: "user",
      recipientId: recipient.userId,
      recipientKeyEpochId: `user:${recipient.userId}:${recipient.userKeyEpoch}:${recipient.userDeviceStateHash}`,
      recipientKeyFingerprint: await toFingerprint(
        recipient.userEncryptionKem.publicKey,
      ),
    },
  ]);
});

test("POST /containers/:containerId/share avoids downstream content-key fanout for additive grants", async () => {
  const { child: created, owner, recipient, root } = await arrangeRootChild();
  const createdBundle = accessManifestFromResponse(created);
  const createdKek = kekStateFromResponse(created);
  const seededContentKeyRows = await seedDownstreamContentKeyRows({
    containerId: created.containerId,
    containerKeyEpoch: createdKek.containerKeyEpoch,
    containerKeyEpochId: createdKek.containerKeyEpochId,
    containerManifestHash: createdBundle.manifestHash,
    owner,
  });
  const baselineCounts =
    await countDownstreamContentKeyRows(seededContentKeyRows);
  expect(baselineCounts).toEqual({
    blobContentKeyEpochs: 1,
    blobContentKeyTargets: 1,
    documentContentKeyEpochs: 1,
    documentContentKeyTargets: 1,
  });
  const sharedToUser = await shareWithUser({
    ancestors: [root.bundle],
    head: created,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });

  expect(await countDownstreamContentKeyRows(seededContentKeyRows)).toEqual(
    baselineCounts,
  );
  expect(sharedToUser.containerKek.containerKeyEpochId).toBe(
    createdKek.containerKeyEpochId,
  );

  const { shared: sharedToGroup } = await shareWithNewGroup({
    ancestors: [root.bundle],
    containerManifestHistory: [
      createdBundle,
      accessManifestFromResponse(sharedToUser),
    ],
    head: sharedToUser,
    parentKekState: root.kekState,
    signer: owner,
    userRecipientKeys: [await userRecipientKey(recipient)],
  });

  expect(await countDownstreamContentKeyRows(seededContentKeyRows)).toEqual(
    baselineCounts,
  );
  expect(sharedToGroup.containerKek.containerKeyEpochId).toBe(
    createdKek.containerKeyEpochId,
  );
});

test("POST /containers/:containerId/share prunes regained tombstones", async () => {
  const { child: created, owner, recipient, root } = await arrangeRootChild();

  // The post-revocation state: the recipient holds a stale access_revoked
  // tombstone for the child plus an undelivered one for a container they are
  // not being re-granted.
  const unrelatedContainerId = crypto.randomUUID();
  await db.insert(containerSyncTombstones).values([
    {
      containerId: created.containerId,
      depth: 1,
      organizationId: created.organizationId,
      parentId: null,
      reason: "access_revoked",
      updatedAt: new Date("2026-12-31T00:00:00.000Z"),
      userId: recipient.userId,
    },
    {
      containerId: unrelatedContainerId,
      depth: 0,
      organizationId: created.organizationId,
      parentId: null,
      reason: "access_revoked",
      updatedAt: new Date("2026-12-31T00:00:00.000Z"),
      userId: recipient.userId,
    },
  ]);

  await shareWithUser({
    ancestors: [root.bundle],
    head: created,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });

  const remaining = await db
    .select({ containerId: containerSyncTombstones.containerId })
    .from(containerSyncTombstones)
    .where(eq(containerSyncTombstones.userId, recipient.userId));
  expect(remaining).toEqual([{ containerId: unrelatedContainerId }]);
});
