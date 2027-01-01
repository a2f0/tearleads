import { expect, spyOn, test } from "bun:test";
import { toFingerprint } from "../../primitives/fingerprint";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { userGrant } from "../containerAccess/containerAccessScenario.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { expectSignatureRequired } from "../core/signatureObligations.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  computeWriteHeaderHash,
  signWriteHeader,
  verifyWriteHeader,
} from "../index";
import { createWriteHeaderFixture } from "./writeHeader.testFixtures";
import { createDocumentWriteScenario } from "./writeHeaderScenario.testFixtures";

test("write headers are signed, hashed, and verified against expected targets", async () => {
  const signing = generateSigningSeedAndKeyPair();
  const accessManifestHash = await fixtureHash("write-access-manifest");
  const targetHash = await fixtureHash("write-targets");
  const organizationId = "organization-1";
  const contentRecordId = "11111111-1111-4111-8111-111111111111";
  const nonceDomainHash = await computeContentRecordNonceDomainHash({
    version: 1,
    organizationId,
    objectKind: "document",
    objectId: "document-1",
    contentKeyEpoch: 1,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId,
  });
  const header = await signWriteHeader(
    {
      dependencyManifestHashes: [],
      version: 1,
      organizationId,
      objectKind: "document",
      objectId: "document-1",
      accessManifestHash,
      contentKeyEpoch: 1,
      targetHash,
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      contentRecordId,
      nonceDomainHash,
      metadataHash: await fixtureHash("metadata"),
      ciphertextHash: await fixtureHash("ciphertext"),
      writerUserId: "user-1",
      writerDeviceId: "device-1",
      writerKeyFingerprint: await toFingerprint(signing.signingPublicKey),
      signedAt: "2026-04-25T12:00:00.000Z",
    },
    signing.signingPrivateKey,
  );

  const verified = await verifyWriteHeader({
    header,
    writerPublicKey: signing.signingPublicKey,
    expectedObject: {
      objectKind: "document",
      objectId: "document-1",
      organizationId,
    },
    expectedAccessManifestHash: accessManifestHash,
    expectedTargetHash: targetHash,
  });
  expect(verified.ok).toBe(true);
  if (verified.ok) {
    expect(verified.value.headerHash).toBe(
      await computeWriteHeaderHash(header),
    );
    expect(verified.value.nonceDomainHash).toBe(nonceDomainHash);
    expect(verified.value.nonceDomain.contentRecordId).toBe(contentRecordId);
  }

  const staleTarget = await verifyWriteHeader({
    header,
    writerPublicKey: signing.signingPublicKey,
    expectedTargetHash: await fixtureHash("stale-target"),
  });
  expectVerificationError(staleTarget, "hash_mismatch");

  const secondNonceDomainHash = await computeContentRecordNonceDomainHash({
    version: 1,
    organizationId,
    objectKind: "document",
    objectId: "document-1",
    contentKeyEpoch: 1,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: "22222222-2222-4222-8222-222222222222",
  });
  expect(secondNonceDomainHash).not.toBe(nonceDomainHash);

  const badNonceDomain = await verifyWriteHeader({
    header: {
      ...header,
      nonceDomainHash: await fixtureHash("wrong-nonce-domain"),
    },
    writerPublicKey: signing.signingPublicKey,
  });
  expectVerificationError(badNonceDomain, "hash_mismatch");
});

test("write headers prove document write access through committed targets", async () => {
  const writerSigning = generateSigningSeedAndKeyPair();
  const readerSigning = generateSigningSeedAndKeyPair();
  const writerUserId = "writer-user";
  const readerUserId = "reader-user";
  const scenario = await createDocumentWriteScenario({
    organizationId: "organization-write-proof",
    documentId: "document-write-proof",
    containers: [
      {
        containerId: "container-write-proof",
        keyMaterialLabel: "container-write-proof-key-1",
        directGrants: [
          userGrant(writerUserId, "write"),
          userGrant(readerUserId, "read"),
        ],
      },
    ],
    writerUserId,
    writerSigning,
    recipientUserIds: [writerUserId, readerUserId],
  });

  const writerHeader = await scenario.signHeader();
  const verifiedWriter = await scenario.verifyHeader({ header: writerHeader });
  expect(verifiedWriter.ok).toBe(true);

  const readerHeader = await scenario.signHeader({
    contentRecordId: "22222222-2222-4222-8222-222222222222",
    signing: readerSigning,
    writerUserId: readerUserId,
  });
  expectVerificationError(
    await scenario.verifyHeader({
      header: readerHeader,
      writerPublicKey: readerSigning.signingPublicKey,
    }),
    "unauthorized",
  );
});

test("a write header accepted without its writer's signature is a fault", async () => {
  const signing = generateSigningSeedAndKeyPair();
  const header = await createWriteHeaderFixture({
    accessManifestHash: await fixtureHash("write-access-manifest"),
    objectId: "document-1",
    organizationId: "organization-1",
    signing,
    targetHash: await fixtureHash("write-targets"),
    writerUserId: "user-1",
  });
  const ask = documentKeyingClient.verifyWriteHeader;
  await expectSignatureRequired(
    () =>
      verifyWriteHeader({ header, writerPublicKey: signing.signingPublicKey }),
    (change) =>
      spyOn(documentKeyingClient, "verifyWriteHeader").mockImplementation(
        (request) => change(ask(request)),
      ),
    "@tearleads/core accepted a write header without its writer's signature",
  );
});
