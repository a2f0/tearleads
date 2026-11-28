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

test("verifyStoredDocumentManifest rejects a stored successor regressing a cited container head", async () => {
  const alice = createTestUser();
  const mallory = createTestUser();
  await registerUser(alice);
  await registerUser(mallory);
  const organizationId = crypto.randomUUID();
  const c1Id = crypto.randomUUID();
  const c2Id = crypto.randomUUID();
  const documentId = crypto.randomUUID();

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
  ).rejects.toThrow(StoredDocumentManifestError);
});
