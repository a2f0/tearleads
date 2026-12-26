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

function toDocumentManifestBundle(manifest: {
  readonly event: unknown;
  readonly manifest: unknown;
  readonly manifestHash: string;
  readonly state: unknown;
}) {
  return toManifestBundleResponse({
    event: manifest.event,
    manifest: manifest.manifest,
    manifestHash: manifest.manifestHash,
    state: manifest.state as KeyingCanonicalJson,
  } as Parameters<typeof toManifestBundleResponse>[0]);
}

function verifyManifest(
  manifest: Parameters<typeof toDocumentManifestBundle>[0],
  containerContext = createContainerWriterProjectionContext(db),
) {
  return verifyStoredDocumentManifest({
    bundle: toDocumentManifestBundle(manifest),
    containerContext,
  });
}

function expectRollbackRejection(
  manifest: Parameters<typeof toDocumentManifestBundle>[0],
) {
  return expect(verifyManifest(manifest)).rejects.toMatchObject({
    message: expect.stringContaining(ROLLBACK_MESSAGE),
    name: StoredDocumentManifestError.name,
  });
}

async function createContainerLineageScenario() {
  const alice = createTestUser();
  const mallory = createTestUser();
  await registerUser(alice);
  await registerUser(mallory);
  const organizationId = crypto.randomUUID();
  const [c1Id, c2Id, c3Id] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];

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

  const storeInitialContainer = async (containerId: string) => {
    const manifest = await createContainerManifestFixture({
      containerId,
      containerKeyEpochId: crypto.randomUUID(),
      directGrants: bothGrants,
      organizationId,
      signer: alice.signing,
      signerUserId: alice.userId,
    });
    await storeVerifiedAccessManifest({ verifiedManifest: manifest }, db);
    return manifest;
  };

  const c1e1 = await storeInitialContainer(c1Id);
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
  const verifiedC1e2 = await verifyContainerAccessManifest({
    event: c1e2Event,
    expectedManifestHash: await computeAccessManifestHash(c1e2Manifest),
    manifest: c1e2Manifest,
    previousContainerPath: [c1e1],
    previousManifest: c1e1,
  });
  if (!verifiedC1e2.ok) {
    throw verifiedC1e2.error;
  }
  const c1e2 = verifiedC1e2.value;
  await storeVerifiedAccessManifest({ verifiedManifest: c1e2 }, db);

  const c2e1 = await storeInitialContainer(c2Id);
  const c3e1 = await storeInitialContainer(c3Id);

  const createDocumentChain = (documentId = crypto.randomUUID()) => {
    let epoch = 0;
    let previousManifestHash: string | null = null;
    const step = async (input: {
      readonly containerId: string;
      readonly containerManifestHash: string;
      readonly dependencyManifestHashes: readonly string[];
      readonly eventType?: "document.link" | "document.unlink";
      readonly linkedContainerIds: readonly string[];
      readonly signer?: ReturnType<typeof createTestUser>;
    }) => {
      epoch += 1;
      const signer = input.signer ?? alice;
      const event = await createVerifiedDocumentAccessEvent({
        body: {
          blobRewraps: [],
          containerId: input.containerId,
          containerManifestHash: input.containerManifestHash,
          eventType: input.eventType ?? "document.link",
        },
        dependencyManifestHashes: [...input.dependencyManifestHashes].sort(),
        objectId: documentId,
        organizationId,
        previousManifestHash,
        signer: signer.signing,
        signerUserId: signer.userId,
      });
      const manifest = await createDocumentLinkSetManifestFixture({
        documentId,
        epoch,
        event,
        linkedContainerIds: [...input.linkedContainerIds].sort(),
        organizationId,
        previousManifestHash,
      });
      await storeVerifiedAccessManifest({ verifiedManifest: manifest }, db);
      previousManifestHash = manifest.manifestHash;
      return manifest;
    };
    return {
      documentId,
      linkC1Current: () =>
        step({
          containerId: c1Id,
          containerManifestHash: c1e2.manifestHash,
          dependencyManifestHashes: [c1e2.manifestHash],
          linkedContainerIds: [c1Id],
        }),
      linkC2WithStaleC1: () =>
        step({
          containerId: c2Id,
          containerManifestHash: c2e1.manifestHash,
          dependencyManifestHashes: [c1e1.manifestHash, c2e1.manifestHash],
          linkedContainerIds: [c1Id, c2Id],
          signer: mallory,
        }),
      step,
    };
  };

  return {
    c1e1,
    c1e2,
    c1Id,
    c2e1,
    c2Id,
    c3e1,
    c3Id,
    createDocumentChain,
    mallory,
  };
}

test("verifyStoredDocumentManifest rejects a stored successor regressing a cited container head", async () => {
  const { c1e1, c1e2, c1Id, c2e1, c2Id, createDocumentChain } =
    await createContainerLineageScenario();

  const regressed = createDocumentChain();
  const d1 = await regressed.linkC1Current();
  expect((await verifyManifest(d1)).manifestHash).toBe(d1.manifestHash);

  const d2 = await regressed.linkC2WithStaleC1();
  await expectRollbackRejection(d2);

  // Positive: an honest successor advancing from c1e1 to descendant c1e2 succeeds.
  const advancing = createDocumentChain();
  await advancing.step({
    containerId: c1Id,
    containerManifestHash: c1e1.manifestHash,
    dependencyManifestHashes: [c1e1.manifestHash],
    linkedContainerIds: [c1Id],
  });
  const adv2 = await advancing.step({
    containerId: c2Id,
    containerManifestHash: c2e1.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash],
    linkedContainerIds: [c1Id, c2Id],
  });
  expect((await verifyManifest(adv2)).manifestHash).toBe(adv2.manifestHash);
});

test("verifyStoredDocumentManifest preserves historical container floors across verification markers", async () => {
  const {
    c1e1,
    c1e2,
    c1Id,
    c2e1,
    c2Id,
    c3e1,
    c3Id,
    createDocumentChain,
    mallory,
  } = await createContainerLineageScenario();

  const chain = createDocumentChain();
  const d1 = await chain.linkC1Current();
  const d2 = await chain.step({
    containerId: c2Id,
    containerManifestHash: c2e1.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash],
    linkedContainerIds: [c1Id, c2Id],
  });
  const d3 = await chain.step({
    containerId: c1Id,
    containerManifestHash: c1e2.manifestHash,
    dependencyManifestHashes: [c1e2.manifestHash, c2e1.manifestHash],
    eventType: "document.unlink",
    linkedContainerIds: [c2Id],
  });
  // D4 cites only C2 and C3 (omitting C1); verifying it persists a DB marker.
  const d4 = await chain.step({
    containerId: c3Id,
    containerManifestHash: c3e1.manifestHash,
    dependencyManifestHashes: [c2e1.manifestHash, c3e1.manifestHash],
    linkedContainerIds: [c2Id, c3Id],
  });
  const d4Context = createContainerWriterProjectionContext(db);
  const verifiedD4 = await verifyManifest(d4, d4Context);
  await d4Context.verificationMarkers.flush();
  expect(verifiedD4.manifestHash).toBe(d4.manifestHash);

  // D5 tries to re-link C1 using stale C1@e1 across D4's verification marker.
  const d5 = await chain.step({
    containerId: c1Id,
    containerManifestHash: c1e1.manifestHash,
    dependencyManifestHashes: [
      c1e1.manifestHash,
      c2e1.manifestHash,
      c3e1.manifestHash,
    ],
    linkedContainerIds: [c1Id, c2Id, c3Id],
    signer: mallory,
  });
  await expectRollbackRejection(d5);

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
  await expect(verifyManifest(d5)).rejects.toThrow(StoredDocumentManifestError);
});

test("old-revision verification markers are retired so regressed histories re-verify and fail", async () => {
  expect(ACCESS_MANIFEST_VERIFICATION_REVISION).toBeGreaterThanOrEqual(2);
  const { createDocumentChain, mallory } =
    await createContainerLineageScenario();

  const chain = createDocumentChain();
  await chain.linkC1Current();
  const d2 = await chain.linkC2WithStaleC1();

  const bundle = toDocumentManifestBundle(d2);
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
    await expectRollbackRejection(d2);
  } finally {
    if (previousSecret === undefined) delete process.env[secretKey];
    else process.env[secretKey] = previousSecret;
    clearProcessVerificationMarkers();
  }
});
