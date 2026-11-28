import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type {
  ContainerAccessManifestState,
  KeyingCanonicalJson,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import {
  computeAccessManifestHash,
  deriveContainerAccessManifest,
} from "@tearleads/crypto";
import {
  createVerifiedContainerAccessEvent,
  createVerifiedDocumentAccessEvent,
} from "@tearleads/crypto/access-event-test-fixtures";
import { fixtureHash } from "@tearleads/crypto/canonical-test-fixtures";
import { createContainerManifestFixture } from "@tearleads/crypto/container-access-test-fixtures";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { registerUser } from "../../../test/helpers/registerUser";
import { storeVerifiedAccessManifest } from "../../access/write/accessManifestStore";
import { createContainerWriterProjectionContext } from "../containers/writerProjection/context";
import { toManifestBundleResponse } from "../containers/writerProjection/records";
import {
  StoredDocumentManifestError,
  verifyStoredDocumentManifest,
} from "./storedDocumentManifestVerification";

const ROLLBACK_MESSAGE =
  "does not descend from the head an earlier signed document statement already proved current";

async function createContainerLineageScenario() {
  const alice = createTestUser();
  const mallory = createTestUser();
  await registerUser(alice);
  await registerUser(mallory);
  const organizationId = crypto.randomUUID();
  const c1Id = crypto.randomUUID();
  const c2Id = crypto.randomUUID();
  const c3Id = crypto.randomUUID();

  const bothGrants = [
    {
      accessLevel: "admin" as const,
      subjectId: alice.userId,
      subjectType: "user" as const,
    },
    {
      accessLevel: "write" as const,
      subjectId: mallory.userId,
      subjectType: "user" as const,
    },
  ].sort((a, b) => a.subjectId.localeCompare(b.subjectId));

  const c1e1 = await createContainerManifestFixture({
    containerId: c1Id,
    containerKeyEpochId: crypto.randomUUID(),
    directGrants: bothGrants,
    organizationId,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: c1e1 }, db);

  const c1e2KeyEpochId = crypto.randomUUID();
  const c1e2Body = {
    containerKeyEpochId: c1e2KeyEpochId,
    containerKeyPublicKey: containerWrappingPublicKeyForTest(c1e2KeyEpochId),
    eventType: "container.revoke" as const,
    keyringHash: await fixtureHash("stored-lineage-keyring"),
    parentManifestHash: null,
    predecessorBridgeHash: await fixtureHash("stored-lineage-bridge"),
    subjectId: mallory.userId,
    subjectType: "user" as const,
  };
  const c1e2Event = await createVerifiedContainerAccessEvent({
    body: c1e2Body,
    dependencyManifestHashes: [c1e1.manifestHash],
    objectId: c1Id,
    organizationId,
    previousManifestHash: c1e1.manifestHash,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  const c1e2State: ContainerAccessManifestState = {
    ...c1e1.state,
    containerKeyEpochId: c1e2KeyEpochId,
    containerKeyPublicKey: c1e2Body.containerKeyPublicKey,
    directGrants: c1e1.state.directGrants.filter(
      (grant) => grant.subjectId !== mallory.userId,
    ),
    epoch: 2,
    eventHash: c1e2Event.eventHash,
    previousManifestHash: c1e1.manifestHash,
  };
  const c1e2Manifest = await deriveContainerAccessManifest(c1e2State);
  const c1e2 = {
    event: c1e2Event,
    manifest: c1e2Manifest,
    manifestHash: await computeAccessManifestHash(c1e2Manifest),
    state: c1e2State,
  } as VerifiedContainerAccessManifest;
  await storeVerifiedAccessManifest({ verifiedManifest: c1e2 }, db);

  const c2e1 = await createContainerManifestFixture({
    containerId: c2Id,
    containerKeyEpochId: crypto.randomUUID(),
    directGrants: bothGrants,
    organizationId,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: c2e1 }, db);

  const c3e1 = await createContainerManifestFixture({
    containerId: c3Id,
    containerKeyEpochId: crypto.randomUUID(),
    directGrants: bothGrants,
    organizationId,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: c3e1 }, db);

  return {
    alice,
    c1e1,
    c1e2,
    c1Id,
    c2e1,
    c2Id,
    c3e1,
    c3Id,
    mallory,
    organizationId,
  };
}

test("verifyStoredDocumentManifest rejects a stored successor regressing a cited container head", async () => {
  const { alice, c1e1, c1e2, c1Id, c2e1, c2Id, mallory, organizationId } =
    await createContainerLineageScenario();
  const documentId = crypto.randomUUID();

  const d1Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: c1Id,
      containerManifestHash: c1e2.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [c1e2.manifestHash],
    objectId: documentId,
    organizationId,
    previousManifestHash: null,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  const d1 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: d1Event,
    linkedContainerIds: [c1Id],
    organizationId,
    previousManifestHash: null,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: d1 }, db);

  // Sanity check: d1 itself (and c1e2 underneath it) verifies cleanly.
  const verifiedD1 = await verifyStoredDocumentManifest({
    bundle: toManifestBundleResponse({
      ...d1,
      state: d1.state as unknown as KeyingCanonicalJson,
    }),
    containerContext: createContainerWriterProjectionContext(db),
  });
  expect(verifiedD1.manifestHash).toBe(d1.manifestHash);

  const d2Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: c2Id,
      containerManifestHash: c2e1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [c1e1.manifestHash, c2e1.manifestHash].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: d1.manifestHash,
    signer: mallory.signing,
    signerUserId: mallory.userId,
  });
  const d2 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 2,
    event: d2Event,
    linkedContainerIds: [c1Id, c2Id].sort(),
    organizationId,
    previousManifestHash: d1.manifestHash,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: d2 }, db);

  await expect(
    verifyStoredDocumentManifest({
      bundle: toManifestBundleResponse({
        ...d2,
        state: d2.state as unknown as KeyingCanonicalJson,
      }),
      containerContext: createContainerWriterProjectionContext(db),
    }),
  ).rejects.toMatchObject({
    message: expect.stringContaining(ROLLBACK_MESSAGE),
    name: StoredDocumentManifestError.name,
  });
});

test("verifyStoredDocumentManifest preserves historical container floors across verification markers", async () => {
  const {
    alice,
    c1e1,
    c1e2,
    c1Id,
    c2e1,
    c2Id,
    c3e1,
    c3Id,
    mallory,
    organizationId,
  } = await createContainerLineageScenario();
  const documentId = crypto.randomUUID();

  // D1 links C1@e2 (Mallory revoked).
  const d1Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: c1Id,
      containerManifestHash: c1e2.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [c1e2.manifestHash],
    objectId: documentId,
    organizationId,
    previousManifestHash: null,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  const d1 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: d1Event,
    linkedContainerIds: [c1Id],
    organizationId,
    previousManifestHash: null,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: d1 }, db);

  // D2 links C2@e1 alongside C1@e2.
  const d2Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: c2Id,
      containerManifestHash: c2e1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: d1.manifestHash,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  const d2 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 2,
    event: d2Event,
    linkedContainerIds: [c1Id, c2Id].sort(),
    organizationId,
    previousManifestHash: d1.manifestHash,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: d2 }, db);

  // D3 unlinks C1@e2, leaving only C2 linked.
  const d3Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: c1Id,
      containerManifestHash: c1e2.manifestHash,
      eventType: "document.unlink",
    },
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: d2.manifestHash,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  const d3 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 3,
    event: d3Event,
    linkedContainerIds: [c2Id],
    organizationId,
    previousManifestHash: d2.manifestHash,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: d3 }, db);

  // D4 links C3@e1 — cites ONLY C2 and C3 (does not mention C1 at all).
  const d4Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: c3Id,
      containerManifestHash: c3e1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [c2e1.manifestHash, c3e1.manifestHash].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: d3.manifestHash,
    signer: alice.signing,
    signerUserId: alice.userId,
  });
  const d4 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 4,
    event: d4Event,
    linkedContainerIds: [c2Id, c3Id].sort(),
    organizationId,
    previousManifestHash: d3.manifestHash,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: d4 }, db);

  // Verify D4 once so its DB verification marker is persisted.
  const verifiedD4 = await verifyStoredDocumentManifest({
    bundle: toManifestBundleResponse({
      ...d4,
      state: d4.state as unknown as KeyingCanonicalJson,
    }),
    containerContext: createContainerWriterProjectionContext(db),
  });
  expect(verifiedD4.manifestHash).toBe(d4.manifestHash);

  // D5 tries to re-link C1 using stale C1@e1 (where Mallory still had write).
  const d5Event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: c1Id,
      containerManifestHash: c1e1.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: [
      c1e1.manifestHash,
      c2e1.manifestHash,
      c3e1.manifestHash,
    ].sort(),
    objectId: documentId,
    organizationId,
    previousManifestHash: d4.manifestHash,
    signer: mallory.signing,
    signerUserId: mallory.userId,
  });
  const d5 = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 5,
    event: d5Event,
    linkedContainerIds: [c1Id, c2Id, c3Id].sort(),
    organizationId,
    previousManifestHash: d4.manifestHash,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: d5 }, db);

  // Fresh context simulates a later request where D4 hits the DB verification marker.
  await expect(
    verifyStoredDocumentManifest({
      bundle: toManifestBundleResponse({
        ...d5,
        state: d5.state as unknown as KeyingCanonicalJson,
      }),
      containerContext: createContainerWriterProjectionContext(db),
    }),
  ).rejects.toMatchObject({
    message: expect.stringContaining(ROLLBACK_MESSAGE),
    name: StoredDocumentManifestError.name,
  });
});
