import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  buildPrincipalStateSigningInput,
  computeAccessEventBodyHash,
  computeContainerKekMaterialId,
  computePrincipalStateHash,
  deriveContainerKekWrappingPublicKey,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  isValidOrganizationLeaveRequest,
  organizationReplacementSigningBytes,
  sign,
  signAccessEvent,
  signOrganizationLeaveRequest,
  signPrincipalState,
  toFingerprint,
  verifyOrganizationReplacementAuthorization,
  verifyPrincipalPolicyBundle,
  verifySignedAccessEvent,
  verifySignedPrincipalStateResult,
  wrapDekForRecipients,
} from "../index";

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function malleatePadBits(canonicalBase64: string, delta = 1): string {
  const index = canonicalBase64.length - 3;
  const charValue = BASE64_ALPHABET.indexOf(canonicalBase64[index] ?? "");
  const nextChar = BASE64_ALPHABET[(charValue & 0x30) | (delta & 0x0f)] ?? "";
  return `${canonicalBase64.slice(0, index)}${nextChar}==`;
}

test("all ML-DSA-87 signature verifiers reject non-canonical base64 encodings", async () => {
  const signing = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  const signerFp = await toFingerprint(signing.signingPublicKey);
  const kemFp = await toFingerprint(kem.publicKey);
  const userId = "550e8400-e29b-41d4-a716-446655440701";
  const orgId = "550e8400-e29b-41d4-a716-446655440702";
  const containerId = "550e8400-e29b-41d4-a716-446655440703";
  const docId = "550e8400-e29b-41d4-a716-446655440704";

  // 1. AccessEvent rejects pad-bit flips, stripped padding, and whitespace.
  const kek = crypto.getRandomValues(new Uint8Array(32));
  const createBody = {
    containerKeyEpochId: await computeContainerKekMaterialId({
      containerId,
      keyEpoch: 1,
      keyMaterial: kek,
    }),
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId,
      keyMaterial: kek,
    }),
    directGrants: [
      {
        accessLevel: "admin" as const,
        subjectId: userId,
        subjectType: "user" as const,
      },
    ],
    eventType: "container.create" as const,
    metadataDocumentId: docId,
    parentContainerId: null,
    parentManifestHash: null,
    referencedPrincipalHeads: [],
    systemSlot: null,
  };
  const signedEvent = await signAccessEvent(
    {
      bodyHash: await computeAccessEventBodyHash(createBody),
      dependencyManifestHashes: [],
      eventId: "550e8400-e29b-41d4-a716-446655440710",
      eventType: "container.create",
      objectId: containerId,
      objectKind: "container",
      organizationId: orgId,
      previousManifestHash: null,
      signedAt: "2026-04-27T00:00:00.000Z",
      signerDeviceId: "dev-1",
      signerKeyFingerprint: signerFp,
      signerUserId: userId,
      version: 1,
    },
    signing.signingPrivateKey,
  );
  expect(
    (
      await verifySignedAccessEvent({
        body: createBody,
        event: signedEvent,
        signerPublicKey: signing.signingPublicKey,
      })
    ).ok,
  ).toBe(true);
  for (const variant of [
    malleatePadBits(signedEvent.signature, 1),
    signedEvent.signature.slice(0, -2),
    `${signedEvent.signature} \n`,
  ]) {
    const result = await verifySignedAccessEvent({
      body: createBody,
      event: { ...signedEvent, signature: variant },
      signerPublicKey: signing.signingPublicKey,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("signature_mismatch");
  }

  // 2. PrincipalState + PrincipalPolicyBundle reject non-canonical signatures.
  const groupId = "550e8400-e29b-41d4-a716-446655440720";
  const projection = [
    {
      identityBundleFingerprint: "1".repeat(64),
      role: "admin" as const,
      userId,
    },
  ];
  const payloadCiphertext = JSON.stringify({ role: "admins", version: 1 });
  const memberKem = generateKemSeedAndKeyPair();
  const [wrapped] = await wrapDekForRecipients(kem.secretKey, [
    memberKem.publicKey,
  ]);
  if (!wrapped) throw new Error("Expected wrapped principal key");
  const memberEnvelopes = [
    {
      kemCipherText: bytesToBase64(wrapped.kemCipherText),
      memberKeyFingerprint: wrapped.keyFingerprint,
      userDeviceStateHash: "a".repeat(64),
      userId,
      userKeyEpoch: 1,
      wrappedKey: bytesToBase64(wrapped.wrappedKey),
    },
  ];
  const signedPrincipal = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      encapsulationPublicKey: bytesToBase64(kem.publicKey),
      externalAuthority: null,
      grants: [],
      keyEpoch: 1,
      keyFingerprint: kemFp,
      memberEnvelopes,
      members: [{ userId }],
      payloadCiphertext,
      prevStateHash: null,
      principalId: groupId,
      principalType: "group",
      projection,
      signedAt: "2026-04-27T00:00:00.000Z",
      signerDeviceId: "root",
      signerUserId: userId,
      signerUserKeyFingerprint: signerFp,
      version: 1,
    }),
    signing.signingPrivateKey,
  );
  const stateHash = await computePrincipalStateHash(signedPrincipal);
  const malleatedPrincipal = {
    ...signedPrincipal,
    signature: malleatePadBits(signedPrincipal.signature, 3),
  };
  expect(
    (
      await verifySignedPrincipalStateResult(
        signedPrincipal,
        signing.signingPublicKey,
      )
    ).ok,
  ).toBe(true);
  expect(
    (
      await verifySignedPrincipalStateResult(
        malleatedPrincipal,
        signing.signingPublicKey,
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await verifyPrincipalPolicyBundle({
        bundle: {
          currentGrants: [],
          currentMemberEnvelopes: {
            envelopes: memberEnvelopes,
            epoch: 1,
            principalId: groupId,
            principalType: "group",
            stateHash,
          },
          currentPayload: { ciphertext: payloadCiphertext },
          currentProjection: projection,
          currentState: { ...malleatedPrincipal, stateHash },
          previousStates: [],
        },
        signerPublicKeys: [
          {
            signingKeyFingerprint: signerFp,
            signingPublicKey: signing.signingPublicKey,
            userId,
          },
        ],
      })
    ).ok,
  ).toBe(false);

  // 3. OrganizationLeaveRequest rejects non-canonical signature.
  const leaveRequest = signOrganizationLeaveRequest(
    {
      membersHead: {
        keyEpoch: 1,
        keyFingerprint: kemFp,
        principalId: groupId,
        stateHash,
        version: 1,
      },
      organizationId: orgId,
      requestedAt: "2026-04-27T00:00:00.000Z",
      signerDeviceId: "root",
      signerKeyFingerprint: signerFp,
      userId,
    },
    signing,
  );
  expect(
    isValidOrganizationLeaveRequest(leaveRequest, signing.signingPublicKey),
  ).toBe(true);
  expect(
    isValidOrganizationLeaveRequest(
      {
        ...leaveRequest,
        signature: `${malleatePadBits(leaveRequest.signature, 5)} \n`,
      },
      signing.signingPublicKey,
    ),
  ).toBe(false);

  // 4. OrganizationReplacementAuthorization rejects non-canonical signature.
  const replacementPayload = {
    adminGroupId: "550e8400-e29b-41d4-a716-446655440731",
    adminGroupStateHash: "2".repeat(64),
    memberGroupId: "550e8400-e29b-41d4-a716-446655440732",
    memberGroupStateHash: "3".repeat(64),
    organizationId: orgId,
    organizationStateHash: "4".repeat(64),
    replacesOrganizationId: "550e8400-e29b-41d4-a716-446655440730",
    rootContainerId: containerId,
    rootManifestHash: "5".repeat(64),
    rootMetadataDocumentId: docId,
    signerDeviceId: "root",
    signerKeyFingerprint: signerFp,
    userId,
  };
  const replacementSig = bytesToBase64(
    sign(
      organizationReplacementSigningBytes(replacementPayload),
      signing.signingPrivateKey,
    ),
  );
  expect(
    verifyOrganizationReplacementAuthorization(
      { ...replacementPayload, signature: replacementSig },
      signing.signingPublicKey,
    ).organizationId,
  ).toBe(orgId);
  expect(() =>
    verifyOrganizationReplacementAuthorization(
      {
        ...replacementPayload,
        signature: `${malleatePadBits(replacementSig, 7)}\n `,
      },
      signing.signingPublicKey,
    ),
  ).toThrow("signature is invalid");
});
