import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  accessManifestPrincipalHeadProjection,
  accessManifests,
  containerKeyEpochs,
  containerKeyWraps,
  documentUpdateSpans,
} from "@tearleads/api-shared/schema";
import type {
  KeyingCanonicalJson,
  ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { eq } from "drizzle-orm";
import {
  createLinkedContainerIds,
  fixtureHash,
  storedRows,
} from "../test/helpers/accessSchemaRows";

test("document_update_spans stores visible causal index rows", async () => {
  const documentId = crypto.randomUUID();
  const updateId = crypto.randomUUID();

  await db.insert(documentUpdateSpans).values([
    {
      documentId,
      updateId,
      peerId: "1",
      startCounter: 0,
      endCounter: 3,
    },
    {
      documentId,
      updateId,
      peerId: "2",
      startCounter: 4,
      endCounter: 9,
    },
  ]);

  const spans = await db
    .select({
      endCounter: documentUpdateSpans.endCounter,
      peerId: documentUpdateSpans.peerId,
      startCounter: documentUpdateSpans.startCounter,
    })
    .from(documentUpdateSpans)
    .where(eq(documentUpdateSpans.updateId, updateId))
    .orderBy(documentUpdateSpans.peerId);

  expect(spans).toEqual([
    {
      endCounter: 3,
      peerId: "1",
      startCounter: 0,
    },
    {
      endCounter: 9,
      peerId: "2",
      startCounter: 4,
    },
  ]);
});

test("access manifest schema stores events, manifests, heads, and projections through Drizzle", async () => {
  const {
    containerId,
    containerKeyEpochId,
    containerManifestHash,
    documentId,
    organizationId,
    writerUserId,
  } = createLinkedContainerIds();
  const eventHash = fixtureHash("event");
  const eventId = crypto.randomUUID();
  const dependencyManifestHash = fixtureHash("dependency-manifest");
  const documentManifestHash = fixtureHash("document-manifest");
  const principalHead = {
    principalType: "group",
    principalId: crypto.randomUUID(),
    version: 1,
    keyEpoch: 1,
    stateHash: fixtureHash("principal-state"),
    keyFingerprint: fixtureHash("principal-key"),
  } satisfies ReferencedPrincipalHead;
  const eventBody = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    systemSlot: null,
    eventType: "container.create",
    containerKeyEpochId,
    directGrants: [],
    metadataDocumentId: documentId,
    parentContainerId: null,
    parentManifestHash: null,
    referencedPrincipalHeads: [principalHead],
  } satisfies KeyingCanonicalJson;
  const manifestState = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    systemSlot: null,
    version: 1,
    containerId,
    organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    directGrants: [],
    referencedPrincipalHeads: [principalHead],
    containerKeyEpochId,
    metadataDocumentId: documentId,
    parentContainerId: null,
    parentManifestHash: null,
  } satisfies KeyingCanonicalJson;
  const eventSignedAt = new Date("2026-05-03T16:00:00.000Z");

  await db.insert(accessEvents).values({
    version: 1,
    eventId,
    eventType: "container.create",
    objectKind: "container",
    objectId: containerId,
    organizationId,
    previousManifestHash: null,
    dependencyManifestHashes: [dependencyManifestHash],
    bodyHash: fixtureHash("body"),
    body: eventBody,
    eventHash,
    signerUserId: writerUserId,
    signerDeviceId: "schema-test-device",
    signerKeyFingerprint: fixtureHash("signer-key"),
    signature: fixtureHash("event-signature"),
    signedAt: eventSignedAt,
  });
  await db.insert(accessManifests).values({
    version: 1,
    objectKind: "container",
    objectId: containerId,
    organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    structuralHash: fixtureHash("structural"),
    grantRoot: fixtureHash("grant-root"),
    referencedPrincipalHeads: [principalHead],
    referencedUserDeviceHeads: [],
    keyTargetHash: fixtureHash("key-target"),
    manifestHash: containerManifestHash,
    state: manifestState,
  });
  await db.insert(accessManifestHeads).values({
    objectKind: "container",
    objectId: containerId,
    organizationId,
    epoch: 1,
    manifestHash: containerManifestHash,
  });
  await db.insert(accessManifestPrincipalHeadProjection).values({
    manifestHash: containerManifestHash,
    objectKind: "container",
    objectId: containerId,
    ...principalHead,
  });
  await db.insert(accessManifestDocumentLinkProjection).values({
    manifestHash: documentManifestHash,
    documentId,
    containerId,
  });

  expect(await storedRows(accessEvents.eventHash, eventHash)).toMatchObject([
    {
      body: eventBody,
      dependencyManifestHashes: [dependencyManifestHash],
      eventHash,
      signedAt: eventSignedAt,
    },
  ]);
  expect(
    await storedRows(accessManifests.manifestHash, containerManifestHash),
  ).toMatchObject([
    {
      manifestHash: containerManifestHash,
      referencedPrincipalHeads: [principalHead],
      state: manifestState,
    },
  ]);
  expect(
    await storedRows(accessManifestHeads.objectId, containerId),
  ).toMatchObject([
    { manifestHash: containerManifestHash, objectId: containerId },
  ]);
  expect(
    await storedRows(
      accessManifestPrincipalHeadProjection.manifestHash,
      containerManifestHash,
    ),
  ).toMatchObject([{ manifestHash: containerManifestHash, ...principalHead }]);
  expect(
    await storedRows(
      accessManifestDocumentLinkProjection.manifestHash,
      documentManifestHash,
    ),
  ).toMatchObject([{ containerId, documentId }]);
});

test("container key schema stores epochs and wraps through Drizzle", async () => {
  const {
    containerId,
    containerKeyEpochId,
    containerManifestHash,
    writerUserId,
  } = createLinkedContainerIds();
  const eventHash = fixtureHash("event");

  await db.insert(containerKeyEpochs).values({
    id: containerKeyEpochId,
    containerId,
    keyEpoch: 1,
    accessManifestHash: containerManifestHash,
    parentContainerKeyEpochId: null,
    createdByEventHash: eventHash,
    createdByManifestHash: containerManifestHash,
  });
  await db.insert(containerKeyWraps).values({
    containerKeyEpochId,
    recipientKind: "user",
    recipientId: writerUserId,
    recipientKeyEpochId: fixtureHash("recipient-key-epoch"),
    recipientKeyFingerprint: fixtureHash("recipient-key-fingerprint"),
    kemCipherText: fixtureHash("kem-cipher-text"),
    wrappedKey: fixtureHash("container-wrapped-key"),
    wrapManifestHash: containerManifestHash,
  });

  expect(
    await storedRows(containerKeyEpochs.id, containerKeyEpochId),
  ).toMatchObject([
    { accessManifestHash: containerManifestHash, id: containerKeyEpochId },
  ]);
  expect(
    await storedRows(
      containerKeyWraps.containerKeyEpochId,
      containerKeyEpochId,
    ),
  ).toMatchObject([{ containerKeyEpochId, recipientId: writerUserId }]);
});
