import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHmac, hkdfSync } from "node:crypto";
import { db } from "@tearleads/api-shared/postgres";
import { accessEvents } from "@tearleads/api-shared/schema";
import {
  ACCESS_MANIFEST_VERIFICATION_REVISION,
  type ContainerAccessManifestState,
  compareCanonicalStrings,
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  isKeyingCanonicalJson,
  type KeyingCanonicalJson,
  removeReferencedUserDeviceHead,
  serializeKeyingCanonicalJson,
  verifyContainerAccessManifest,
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
import { eq } from "drizzle-orm";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  storeVerifiedAccessManifest,
  updateAccessManifestVerificationMacs,
} from "../../access/write/accessManifestStore";
import { sha256Hex } from "../../utils/sha256";
import { createContainerWriterProjectionContext } from "../containers/writerProjection/context";
import { toManifestBundleResponse } from "../containers/writerProjection/records";
import { clearProcessVerificationMarkers } from "../containers/writerProjection/verificationMarkers";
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
  ].sort((a, b) => compareCanonicalStrings(a.subjectId, b.subjectId));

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
  const c1e2UserHeads = removeReferencedUserDeviceHead(
    c1e1.state.referencedUserDeviceHeads,
    { subjectId: mallory.userId, subjectType: "user" },
  );
  const c1e2Body = {
    containerKeyEpochId: c1e2KeyEpochId,
    containerKeyPublicKey: containerWrappingPublicKeyForTest(c1e2KeyEpochId),
    eventType: "container.revoke" as const,
    keyringHash: await fixtureHash("stored-lineage-keyring"),
    parentManifestHash: null,
    predecessorBridgeHash: await fixtureHash("stored-lineage-bridge"),
    referencedUserDeviceHeads: c1e2UserHeads,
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
    referencedUserDeviceHeads: c1e2UserHeads,
    epoch: 2,
    eventHash: c1e2Event.eventHash,
    previousManifestHash: c1e1.manifestHash,
  };
  const c1e2Manifest = await deriveContainerAccessManifest(c1e2State);
  const c1e2ManifestHash = await computeAccessManifestHash(c1e2Manifest);
  const verifiedC1e2 = await verifyContainerAccessManifest({
    event: c1e2Event,
    expectedManifestHash: c1e2ManifestHash,
    manifest: c1e2Manifest,
    previousContainerPath: [c1e1],
    previousManifest: c1e1,
  });
  if (!verifiedC1e2.ok) {
    throw verifiedC1e2.error;
  }
  const c1e2 = verifiedC1e2.value;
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

async function storeDocStep(input: {
  readonly containerId: string;
  readonly containerManifestHash: string;
  readonly dependencyManifestHashes: readonly string[];
  readonly documentId: string;
  readonly epoch: number;
  readonly eventType: "document.link" | "document.unlink";
  readonly linkedContainerIds: readonly string[];
  readonly organizationId: string;
  readonly previousManifestHash: string | null;
  readonly signer: ReturnType<typeof createTestUser>;
}) {
  const event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: input.containerId,
      containerManifestHash: input.containerManifestHash,
      eventType: input.eventType,
    },
    dependencyManifestHashes: [...input.dependencyManifestHashes].sort(),
    objectId: input.documentId,
    organizationId: input.organizationId,
    previousManifestHash: input.previousManifestHash,
    signer: input.signer.signing,
    signerUserId: input.signer.userId,
  });
  const manifest = await createDocumentLinkSetManifestFixture({
    documentId: input.documentId,
    epoch: input.epoch,
    event,
    linkedContainerIds: [...input.linkedContainerIds].sort(),
    organizationId: input.organizationId,
    previousManifestHash: input.previousManifestHash,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: manifest }, db);
  return manifest;
}

test("verifyStoredDocumentManifest rejects a stored successor regressing a cited container head", async () => {
  const { alice, c1e1, c1e2, c1Id, c2e1, c2Id, mallory, organizationId } =
    await createContainerLineageScenario();
  const documentId = crypto.randomUUID();

  const d1 = await storeDocStep({
    containerId: c1Id,
    containerManifestHash: c1e2.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash],
    documentId,
    epoch: 1,
    eventType: "document.link",
    linkedContainerIds: [c1Id],
    organizationId,
    previousManifestHash: null,
    signer: alice,
  });
  const verifiedD1 = await verifyStoredDocumentManifest({
    bundle: toManifestBundleResponse({
      ...d1,
      state: d1.state as unknown as KeyingCanonicalJson,
    }),
    containerContext: createContainerWriterProjectionContext(db),
  });
  expect(verifiedD1.manifestHash).toBe(d1.manifestHash);

  const d2 = await storeDocStep({
    containerId: c2Id,
    containerManifestHash: c2e1.manifestHash,
    dependencyManifestHashes: [c1e1.manifestHash, c2e1.manifestHash],
    documentId,
    epoch: 2,
    eventType: "document.link",
    linkedContainerIds: [c1Id, c2Id],
    organizationId,
    previousManifestHash: d1.manifestHash,
    signer: mallory,
  });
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
  // Positive: an honest successor advancing from c1e1 to descendant c1e2 succeeds.
  const advancingDocId = crypto.randomUUID();
  const adv1 = await storeDocStep({
    containerId: c1Id,
    containerManifestHash: c1e1.manifestHash,
    dependencyManifestHashes: [c1e1.manifestHash],
    documentId: advancingDocId,
    epoch: 1,
    eventType: "document.link",
    linkedContainerIds: [c1Id],
    organizationId,
    previousManifestHash: null,
    signer: alice,
  });
  const adv2 = await storeDocStep({
    containerId: c2Id,
    containerManifestHash: c2e1.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash],
    documentId: advancingDocId,
    epoch: 2,
    eventType: "document.link",
    linkedContainerIds: [c1Id, c2Id],
    organizationId,
    previousManifestHash: adv1.manifestHash,
    signer: alice,
  });
  const verifiedAdv2 = await verifyStoredDocumentManifest({
    bundle: toManifestBundleResponse({
      ...adv2,
      state: adv2.state as unknown as KeyingCanonicalJson,
    }),
    containerContext: createContainerWriterProjectionContext(db),
  });
  expect(verifiedAdv2.manifestHash).toBe(adv2.manifestHash);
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

  const d1 = await storeDocStep({
    containerId: c1Id,
    containerManifestHash: c1e2.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash],
    documentId,
    epoch: 1,
    eventType: "document.link",
    linkedContainerIds: [c1Id],
    organizationId,
    previousManifestHash: null,
    signer: alice,
  });
  const d2 = await storeDocStep({
    containerId: c2Id,
    containerManifestHash: c2e1.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash],
    documentId,
    epoch: 2,
    eventType: "document.link",
    linkedContainerIds: [c1Id, c2Id],
    organizationId,
    previousManifestHash: d1.manifestHash,
    signer: alice,
  });
  const d3 = await storeDocStep({
    containerId: c1Id,
    containerManifestHash: c1e2.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash],
    documentId,
    epoch: 3,
    eventType: "document.unlink",
    linkedContainerIds: [c2Id],
    organizationId,
    previousManifestHash: d2.manifestHash,
    signer: alice,
  });
  // D4 cites only C2 and C3 (omitting C1); verifying it persists a DB marker.
  const d4 = await storeDocStep({
    containerId: c3Id,
    containerManifestHash: c3e1.manifestHash,
    dependencyManifestHashes: [c2e1.manifestHash, c3e1.manifestHash],
    documentId,
    epoch: 4,
    eventType: "document.link",
    linkedContainerIds: [c2Id, c3Id],
    organizationId,
    previousManifestHash: d3.manifestHash,
    signer: alice,
  });
  const d4Context = createContainerWriterProjectionContext(db);
  const verifiedD4 = await verifyStoredDocumentManifest({
    bundle: toManifestBundleResponse({
      ...d4,
      state: d4.state as unknown as KeyingCanonicalJson,
    }),
    containerContext: d4Context,
  });
  await d4Context.verificationMarkers.flush();
  expect(verifiedD4.manifestHash).toBe(d4.manifestHash);

  // D5 tries to re-link C1 using stale C1@e1 across D4's verification marker.
  const d5 = await storeDocStep({
    containerId: c1Id,
    containerManifestHash: c1e1.manifestHash,
    dependencyManifestHashes: [
      c1e1.manifestHash,
      c2e1.manifestHash,
      c3e1.manifestHash,
    ],
    documentId,
    epoch: 5,
    eventType: "document.link",
    linkedContainerIds: [c1Id, c2Id, c3Id],
    organizationId,
    previousManifestHash: d4.manifestHash,
    signer: mallory,
  });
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

  // Tampering with D1–D3 in storage to strip C1@e2 while D4's DB marker stays
  // intact must be rejected during floor reconstruction, never bypassing floors.
  for (const [eventHash, deps] of [
    [d1.event.eventHash, [c1e1.manifestHash]],
    [d2.event.eventHash, [c1e1.manifestHash, c2e1.manifestHash].sort()],
    [d3.event.eventHash, [c1e1.manifestHash, c2e1.manifestHash].sort()],
  ] as const) {
    await db
      .update(accessEvents)
      .set({ dependencyManifestHashes: [...deps] })
      .where(eq(accessEvents.eventHash, eventHash));
  }
  clearProcessVerificationMarkers();
  await expect(
    verifyStoredDocumentManifest({
      bundle: toManifestBundleResponse({
        ...d5,
        state: d5.state as unknown as KeyingCanonicalJson,
      }),
      containerContext: createContainerWriterProjectionContext(db),
    }),
  ).rejects.toThrow(StoredDocumentManifestError);
});

test("old-revision verification markers are retired so regressed histories re-verify and fail", async () => {
  expect(ACCESS_MANIFEST_VERIFICATION_REVISION).toBeGreaterThanOrEqual(2);
  const { alice, c1e1, c1e2, c1Id, c2e1, c2Id, mallory, organizationId } =
    await createContainerLineageScenario();
  const documentId = crypto.randomUUID();

  const d1 = await storeDocStep({
    containerId: c1Id,
    containerManifestHash: c1e2.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash],
    documentId,
    epoch: 1,
    eventType: "document.link",
    linkedContainerIds: [c1Id],
    organizationId,
    previousManifestHash: null,
    signer: alice,
  });
  const d2 = await storeDocStep({
    containerId: c2Id,
    containerManifestHash: c2e1.manifestHash,
    dependencyManifestHashes: [c1e1.manifestHash, c2e1.manifestHash],
    documentId,
    epoch: 2,
    eventType: "document.link",
    linkedContainerIds: [c1Id, c2Id],
    organizationId,
    previousManifestHash: d1.manifestHash,
    signer: mallory,
  });

  const bundle = toManifestBundleResponse({
    ...d2,
    state: d2.state as unknown as KeyingCanonicalJson,
  });
  if (!isKeyingCanonicalJson(bundle)) {
    throw new Error("Expected canonical manifest bundle");
  }
  const secretKey = "DOCUMENT_SYNC_CURSOR_HMAC_KEY";
  const previousSecret = process.env[secretKey];
  const testSecret = "test-marker-revision-secret-value-0123456789abcdef";
  process.env[secretKey] = testSecret;
  try {
    clearProcessVerificationMarkers();
    const key = Buffer.from(
      hkdfSync(
        "sha256",
        testSecret,
        Buffer.alloc(0),
        "tearleads.access-manifest-verification.v1",
        32,
      ),
    );
    const legacyMessage = serializeKeyingCanonicalJson([
      "tearleads.access-manifest-verification.v1",
      1,
      1,
      bundle.manifestHash,
      sha256Hex(serializeKeyingCanonicalJson(bundle)),
      Buffer.from(mallory.signing.signingPublicKey).toString("base64"),
    ]);
    const mac = createHmac("sha256", key)
      .update(legacyMessage)
      .digest("base64");
    await updateAccessManifestVerificationMacs(
      new Map([[d2.manifestHash, mac]]),
      db,
    );
    await expect(
      verifyStoredDocumentManifest({
        bundle,
        containerContext: createContainerWriterProjectionContext(db),
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(ROLLBACK_MESSAGE),
      name: StoredDocumentManifestError.name,
    });
  } finally {
    if (previousSecret === undefined) delete process.env[secretKey];
    else process.env[secretKey] = previousSecret;
    clearProcessVerificationMarkers();
  }
});
