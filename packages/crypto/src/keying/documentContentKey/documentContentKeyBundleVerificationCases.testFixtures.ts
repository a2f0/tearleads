import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import {
  bridge,
  type Fixture,
  keyring,
  type NamedInput,
  otherDocument,
  otherSigner,
  tampered,
  VERIFY_BUNDLE,
  verifyFixture,
} from "./documentContentKeyBundleVerificationVectors.testFixtures";
import {
  COMMITMENT_3,
  vectorBase64,
  vectorBridge,
  vectorHash,
  vectorKeyring,
} from "./documentContentKeyVectors.testFixtures";

/*
 * The inputs the bundle verifier's vectors are recorded from, in the order
 * the verifier checks what each gets wrong. They are in several functions
 * only because one would be too long.
 */

function inputs1(fixture: Fixture): readonly NamedInput[] {
  const {
    unsigned,
    signed,
    honest,
    honestFirstEpoch,
    required,
    expecting,
    opening0,
    opening1,
  } = fixture;
  return [
    ["an honest bundle past epoch 1", honest],
    [
      "an honest bundle held to no more than it must be",
      { ...honest, expected: required },
    ],
    ["an honest bundle at epoch 1", honestFirstEpoch],
    [
      "an honest bundle whose optional expectations are null or undefined",
      expecting({
        expectedLinkSetManifestHash: undefined,
        expectedOpeningContainerManifestHashes: undefined,
        expectedAuthorizingManifestHashes: undefined,
        expectedPredecessorCommitment: null,
        expectedSignerUserId: undefined,
        expectedSignerDeviceId: undefined,
      }),
    ],
    [
      "expected manifests that repeat and are out of order",
      expecting({
        expectedOpeningContainerManifestHashes: [opening1, opening0, opening1],
        expectedAuthorizingManifestHashes: [
          ...unsigned.authorizingManifestHashes,
        ].reverse(),
      }),
    ],

    // Refused before the signature is reached, in the order they are checked.
    [
      "a bundle of version 2",
      { ...honest, bundle: { ...signed, version: 2 as 1 } },
    ],
    [
      "a bundle of version 2 under another signer's key",
      {
        ...honest,
        bundle: { ...signed, version: 2 as 1 },
        signerPublicKey: bytesToBase64(otherSigner.signingPublicKey),
      },
    ],
    [
      "another signer's key",
      {
        ...honest,
        signerPublicKey: bytesToBase64(otherSigner.signingPublicKey),
      },
    ],
  ];
}

function inputs2(fixture: Fixture): readonly NamedInput[] {
  const { honest, expecting } = fixture;
  return [
    [
      "another signer's key and another document",
      {
        ...expecting({ expectedDocumentId: otherDocument }),
        signerPublicKey: bytesToBase64(otherSigner.signingPublicKey),
      },
    ],
    ["an empty signer key", { ...honest, signerPublicKey: "" }],
    ["another document", expecting({ expectedDocumentId: otherDocument })],
    [
      "another document and organization",
      expecting({
        expectedDocumentId: otherDocument,
        expectedOrganizationId: "organization-2",
      }),
    ],
    [
      "a document whose id has a lone surrogate",
      expecting({ expectedDocumentId: "document-\ud800" }),
    ],
    [
      "another organization",
      expecting({ expectedOrganizationId: "organization-2" }),
    ],
    [
      "another organization and a later epoch",
      expecting({
        expectedOrganizationId: "organization-2",
        expectedContentKeyEpoch: 3,
      }),
    ],
    ["a later epoch", expecting({ expectedContentKeyEpoch: 3 })],
    [
      "a fraction of an epoch later",
      expecting({ expectedContentKeyEpoch: 2.5 }),
    ],
    ["an earlier epoch", expecting({ expectedContentKeyEpoch: 1 })],
    ["no epoch", expecting({ expectedContentKeyEpoch: Number.NaN })],
    [
      "a later epoch and another commitment",
      expecting({
        expectedContentKeyEpoch: 3,
        expectedContentKeyCommitment: COMMITMENT_3,
      }),
    ],
    [
      "another commitment",
      expecting({ expectedContentKeyCommitment: COMMITMENT_3 }),
    ],
    [
      "another commitment and link set",
      expecting({
        expectedContentKeyCommitment: COMMITMENT_3,
        expectedLinkSetManifestHash: vectorHash("0"),
      }),
    ],
  ];
}

function inputs3(fixture: Fixture): readonly NamedInput[] {
  const { unsigned, expecting, opening0 } = fixture;
  return [
    [
      "another link set",
      expecting({ expectedLinkSetManifestHash: vectorHash("0") }),
    ],
    [
      "another link set and other opening containers",
      expecting({
        expectedLinkSetManifestHash: vectorHash("0"),
        expectedOpeningContainerManifestHashes: [vectorHash("0")],
      }),
    ],
    [
      "other opening containers",
      expecting({
        expectedOpeningContainerManifestHashes: [
          vectorHash("0"),
          vectorHash("7"),
        ],
      }),
    ],
    [
      "fewer opening containers",
      expecting({ expectedOpeningContainerManifestHashes: [opening0] }),
    ],
    [
      "more opening containers",
      expecting({
        expectedOpeningContainerManifestHashes: [
          ...unsigned.openingContainerManifestHashes,
          vectorHash("d"),
        ],
      }),
    ],
    [
      "no opening containers",
      expecting({ expectedOpeningContainerManifestHashes: [] }),
    ],
    [
      "other opening containers and authorizing manifests",
      expecting({
        expectedOpeningContainerManifestHashes: [vectorHash("0")],
        expectedAuthorizingManifestHashes: [vectorHash("0")],
      }),
    ],
    [
      "other authorizing manifests",
      expecting({
        expectedAuthorizingManifestHashes:
          unsigned.openingContainerManifestHashes,
      }),
    ],
  ];
}

function inputs4(fixture: Fixture): readonly NamedInput[] {
  const { signed, honest, expecting } = fixture;
  return [
    [
      "other authorizing manifests and another user",
      expecting({
        expectedAuthorizingManifestHashes: [vectorHash("0")],
        expectedSignerUserId: "user-2",
      }),
    ],
    ["another user", expecting({ expectedSignerUserId: "user-2" })],
    [
      "another user and device",
      expecting({
        expectedSignerUserId: "user-2",
        expectedSignerDeviceId: "device-2",
      }),
    ],
    ["another device", expecting({ expectedSignerDeviceId: "device-2" })],
    [
      "another device and a signature that is no signature",
      {
        ...expecting({ expectedSignerDeviceId: "device-2" }),
        bundle: { ...signed, signature: "c2lnbmF0dXJl" },
      },
    ],
    [
      "a signature that is no signature",
      { ...honest, bundle: { ...signed, signature: "c2lnbmF0dXJl" } },
    ],
    [
      "a signature that is not canonical base64",
      { ...honest, bundle: { ...signed, signature: `${signed.signature}\n` } },
    ],
    [
      "a signature one byte short",
      {
        ...honest,
        bundle: {
          ...signed,
          signature: bytesToBase64(base64ToBytes(signed.signature).subarray(1)),
        },
      },
    ],
    [
      "a signature that is no signature and no bridge",
      {
        ...honest,
        bundle: { ...signed, signature: "c2lnbmF0dXJl" },
        predecessorBridge: null,
      },
    ],
  ];
}

function inputs5(fixture: Fixture): readonly NamedInput[] {
  const {
    signed,
    honest,
    honestFirstEpoch,
    expecting,
    shortKey,
    shortKeyFingerprint,
  } = fixture;
  return [
    [
      "an id with a lone surrogate under a signature of the right length",
      {
        ...expecting({ expectedDocumentId: "document-\ud800" }),
        bundle: { ...signed, documentId: "document-\ud800" },
        signatureHolds: false,
      },
    ],

    // Refused by the signature.
    [
      "a signature with one bit changed",
      {
        ...honest,
        bundle: { ...signed, signature: tampered(signed.signature) },
        signatureHolds: false,
      },
    ],
    [
      "a bundle signed at another time than its signature covers",
      {
        ...honest,
        bundle: { ...signed, signedAt: "2026-12-04T12:05:00.001Z" },
        signatureHolds: false,
      },
    ],
    [
      "a signer key of the wrong length",
      {
        ...honest,
        bundle: {
          ...signed,
          signerKeyFingerprint: shortKeyFingerprint,
        },
        signerPublicKey: bytesToBase64(shortKey),
        signatureHolds: false,
      },
    ],
    [
      "a signature with one bit changed and no bridge",
      {
        ...honest,
        bundle: { ...signed, signature: tampered(signed.signature) },
        predecessorBridge: null,
        sealedKeyring: null,
        signatureHolds: false,
      },
    ],

    // Refused after the signature held.
    [
      "a bundle at epoch 1 with a bridge",
      { ...honestFirstEpoch, predecessorBridge: bridge },
    ],
  ];
}

function inputs6(fixture: Fixture): readonly NamedInput[] {
  const { honest, honestFirstEpoch, expecting } = fixture;
  return [
    [
      "a bundle at epoch 1 with a keyring",
      { ...honestFirstEpoch, sealedKeyring: keyring },
    ],
    [
      "a bundle at epoch 1 with a bridge and a keyring",
      {
        ...honestFirstEpoch,
        predecessorBridge: bridge,
        sealedKeyring: keyring,
      },
    ],
    [
      "a bundle at epoch 1 with a keyring that is not required",
      {
        ...honestFirstEpoch,
        sealedKeyring: keyring,
        requireSealedKeyring: false,
      },
    ],
    ["no bridge", { ...honest, predecessorBridge: null }],
    [
      "no bridge and no keyring",
      { ...honest, predecessorBridge: null, sealedKeyring: null },
    ],
    [
      "a bridge that is no bridge",
      { ...honest, predecessorBridge: { ...bridge, version: 2 as 1 } },
    ],
    [
      "a bridge of another document",
      {
        ...honest,
        predecessorBridge: { ...bridge, documentId: otherDocument },
      },
    ],
    [
      "a bridge to another epoch",
      { ...honest, predecessorBridge: vectorBridge(3) },
    ],
    [
      "a bridge to another commitment",
      {
        ...honest,
        predecessorBridge: { ...bridge, successorCommitment: COMMITMENT_3 },
      },
    ],
    [
      "a bridge of another document from another predecessor",
      {
        ...expecting({ expectedPredecessorCommitment: COMMITMENT_3 }),
        predecessorBridge: { ...bridge, documentId: otherDocument },
      },
    ],
  ];
}

function inputs7(fixture: Fixture): readonly NamedInput[] {
  const { honest, expecting } = fixture;
  return [
    [
      "a bridge from another predecessor",
      expecting({ expectedPredecessorCommitment: COMMITMENT_3 }),
    ],
    [
      "a bridge from another predecessor that is not the committed one",
      {
        ...expecting({ expectedPredecessorCommitment: COMMITMENT_3 }),
        predecessorBridge: { ...bridge, iv: vectorBase64(12, 6) },
      },
    ],
    [
      "a bridge that is not the committed one",
      { ...honest, predecessorBridge: { ...bridge, iv: vectorBase64(12, 6) } },
    ],
    [
      "a bridge from a predecessor nothing is expected of",
      expecting({ expectedPredecessorCommitment: undefined }),
    ],
    [
      "a bridge that is not the committed one and no keyring",
      {
        ...honest,
        predecessorBridge: { ...bridge, iv: vectorBase64(12, 6) },
        sealedKeyring: null,
      },
    ],
    ["no keyring", { ...honest, sealedKeyring: null }],
    [
      "no keyring, required",
      { ...honest, sealedKeyring: null, requireSealedKeyring: true },
    ],
    [
      "no keyring, not required",
      { ...honest, sealedKeyring: null, requireSealedKeyring: false },
    ],
    [
      "a keyring that is no keyring",
      { ...honest, sealedKeyring: { ...keyring, version: 2 as 1 } },
    ],
    [
      "a keyring that is no keyring, not required",
      {
        ...honest,
        sealedKeyring: { ...keyring, version: 2 as 1 },
        requireSealedKeyring: false,
      },
    ],
    [
      "a keyring of another document",
      { ...honest, sealedKeyring: { ...keyring, documentId: otherDocument } },
    ],
    [
      "a keyring at another epoch",
      { ...honest, sealedKeyring: vectorKeyring(3) },
    ],
  ];
}

function inputs8(fixture: Fixture): readonly NamedInput[] {
  const { honest } = fixture;
  return [
    [
      "a keyring of another commitment",
      {
        ...honest,
        sealedKeyring: { ...keyring, contentKeyCommitment: COMMITMENT_3 },
      },
    ],
    [
      "a keyring that is not the committed one",
      { ...honest, sealedKeyring: { ...keyring, iv: vectorBase64(12, 6) } },
    ],
    [
      "a keyring whose sealed text is not the committed one",
      {
        ...honest,
        sealedKeyring: { ...keyring, sealed: vectorBase64(88, 12) },
      },
    ],
  ];
}

export async function verifyCases(): Promise<KeyingVectorCase[]> {
  const built = await verifyFixture();
  const inputs = [
    ...inputs1(built),
    ...inputs2(built),
    ...inputs3(built),
    ...inputs4(built),
    ...inputs5(built),
    ...inputs6(built),
    ...inputs7(built),
    ...inputs8(built),
  ];
  return inputs.map(([name, args]) => ({
    name: `${VERIFY_BUNDLE} of ${name}`,
    op: VERIFY_BUNDLE,
    args: { ...args },
  }));
}
