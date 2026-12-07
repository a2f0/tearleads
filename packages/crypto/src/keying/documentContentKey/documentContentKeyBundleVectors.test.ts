import { test } from "bun:test";
import { bytesToHex } from "../../primitives/hex";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  computeDocumentContentKeyBundleHash,
  documentContentKeyBundleSigningInput,
  normalizeSignedDocumentContentKeyBundle,
  normalizeUnsignedDocumentContentKeyBundle,
} from "./documentContentKeyBundle";
import type {
  SignedDocumentContentKeyBundle,
  UnsignedDocumentContentKeyBundle,
} from "./documentContentKeyTypes";
import {
  NOT_ARTIFACTS,
  vectorFirstEpochBundle,
  vectorHash,
  vectorHashes,
  vectorUnsignedBundle,
} from "./documentContentKeyVectors.testFixtures";

const UNSIGNED = "normalizeUnsignedBundle";
const SIGNED = "normalizeSignedBundle";
const HASH = "bundleHash";
const FRAME = "bundleSigningFrame";

const unsigned = vectorUnsignedBundle();
const firstEpoch = vectorFirstEpochBundle();
// A normalizer reads a signature as a string and nothing more.
const signed = { ...unsigned, signature: "c2lnbmF0dXJl" };

/** Bundles a normalizer answers differently, by what sets each apart. */
const UNSIGNED_BUNDLES: readonly (readonly [string, unknown])[] = [
  ["a bundle past epoch 1", unsigned],
  ["a bundle at epoch 1", firstEpoch],
  [
    "a bundle with its keys in another order",
    Object.fromEntries(Object.entries(unsigned).reverse()),
  ],
  ["a bundle with an extra key", { ...unsigned, extra: 1 }],
  ["a bundle with an undefined extra key", { ...unsigned, extra: undefined }],
  ["a signed bundle", signed],
  ["a bundle of version 2", { ...unsigned, version: 2 }],
  [
    "a bundle that opens no container",
    { ...unsigned, openingContainerManifestHashes: [] },
  ],
  [
    "a bundle that opens the most containers",
    { ...unsigned, openingContainerManifestHashes: vectorHashes(64) },
  ],
  [
    "a bundle that opens too many containers",
    { ...unsigned, openingContainerManifestHashes: vectorHashes(65) },
  ],
  [
    "a bundle that opens too many containers, one of them no hash",
    {
      ...unsigned,
      openingContainerManifestHashes: [...vectorHashes(64), "nope"],
    },
  ],
  [
    "a bundle that opens a container twice",
    {
      ...unsigned,
      openingContainerManifestHashes: [vectorHash("b"), vectorHash("b")],
    },
  ],
  [
    "a bundle whose opening containers are out of order",
    {
      ...unsigned,
      openingContainerManifestHashes: [vectorHash("c"), vectorHash("b")],
    },
  ],
  [
    "a bundle whose opening containers are out of order and repeat",
    {
      ...unsigned,
      openingContainerManifestHashes: [
        vectorHash("c"),
        vectorHash("b"),
        vectorHash("c"),
      ],
    },
  ],
  [
    "a bundle with an opening container that is no hash",
    {
      ...unsigned,
      openingContainerManifestHashes: [vectorHash("b"), vectorHash("B")],
    },
  ],
  [
    "a bundle that no manifest authorizes",
    { ...unsigned, authorizingManifestHashes: [] },
  ],
  [
    "a bundle a manifest authorizes twice",
    {
      ...unsigned,
      authorizingManifestHashes: [vectorHash("d"), vectorHash("d")],
    },
  ],
  [
    "a bundle whose authorizing manifests are out of order",
    {
      ...unsigned,
      authorizingManifestHashes: [vectorHash("d"), vectorHash("b")],
    },
  ],
  [
    "a bundle with an authorizing manifest that is no hash",
    { ...unsigned, authorizingManifestHashes: [vectorHash("b"), 1] },
  ],
  ["a bundle at the last epoch", { ...unsigned, contentKeyEpoch: 65536 }],
  ["a bundle past the last epoch", { ...unsigned, contentKeyEpoch: 65537 }],
  [
    "a bundle at epoch 1 with a bridge and a keyring",
    { ...unsigned, contentKeyEpoch: 1 },
  ],
  [
    "a bundle at epoch 1 with a bridge",
    { ...firstEpoch, predecessorBridgeHash: vectorHash("e") },
  ],
  [
    "a bundle at epoch 1 with a keyring",
    { ...firstEpoch, sealedKeyringHash: vectorHash("f") },
  ],
  [
    "a bundle past epoch 1 without a bridge",
    { ...unsigned, predecessorBridgeHash: null },
  ],
  [
    "a bundle past epoch 1 without a keyring",
    { ...unsigned, sealedKeyringHash: null },
  ],
  [
    "a bundle past epoch 1 with neither",
    { ...unsigned, predecessorBridgeHash: null, sealedKeyringHash: null },
  ],
  [
    "a bundle with the longest device name",
    { ...unsigned, signerDeviceId: "d".repeat(128) },
  ],
  [
    "a bundle with too long a device name",
    { ...unsigned, signerDeviceId: "d".repeat(129) },
  ],
  [
    "a bundle with a control character in its device name",
    { ...unsigned, signerDeviceId: "device\u0007" },
  ],
  [
    "a bundle with a device name of other scripts",
    { ...unsigned, signerDeviceId: "é\u{1f600}" },
  ],
  [
    "a bundle signed at no canonical time",
    { ...unsigned, signedAt: "2026-12-04T12:05:00Z" },
  ],
  [
    "a bundle with ids of other scripts",
    {
      ...unsigned,
      documentId: "é\u{1f600}",
      organizationId: "",
      signerUserId: "￿",
    },
  ],
  [
    "a bundle with ids that have lone surrogates",
    {
      ...unsigned,
      signerUserId: "u\ud800",
      organizationId: "o\udc00",
      documentId: "d\ud800",
    },
  ],
  ...NOT_ARTIFACTS,
  ["an array", [unsigned]],
];

const SIGNED_BUNDLES: readonly (readonly [string, unknown])[] = [
  ["a bundle past epoch 1", signed],
  ["a bundle at epoch 1", { ...firstEpoch, signature: "c2lnbmF0dXJl" }],
  [
    "a bundle with its keys in another order",
    Object.fromEntries(Object.entries(signed).reverse()),
  ],
  ["an unsigned bundle", unsigned],
  ["a bundle with an extra key", { ...signed, extra: 1 }],
  [
    "a bundle with a field and its signature refused",
    { ...signed, documentId: 1, signature: 1 },
  ],
  [
    "a bundle whose signature is not base64",
    { ...signed, signature: "not a signature" },
  ],
  [
    "a bundle whose signature has a lone surrogate",
    { ...signed, signature: "s\ud800" },
  ],
  [
    "a bundle with a lone surrogate in an id and in its signature",
    { ...signed, documentId: "d\ud800", signature: "s\ud800" },
  ],
  ...NOT_ARTIFACTS,
];

function bundleCases(
  op: string,
  bundles: readonly (readonly [string, unknown])[],
): KeyingVectorCase[] {
  return bundles.map(([name, bundle]) => ({
    name: `${op} of ${name}`,
    op,
    args: { bundle },
  }));
}

/** The probes of the fields a signed bundle adds to, or reads before, an
 * unsigned one's. */
const signedProbes = fieldProbeCases(SIGNED, "bundle", signed).filter(
  ({ name }) =>
    name.startsWith(`${SIGNED} with signature `) ||
    name.startsWith(`${SIGNED} with version `),
);

const cases: KeyingVectorCase[] = [
  ...bundleCases(UNSIGNED, UNSIGNED_BUNDLES),
  ...fieldProbeCases(UNSIGNED, "bundle", unsigned),
  ...bundleCases(SIGNED, SIGNED_BUNDLES),
  ...signedProbes,
  ...bundleCases(HASH, SIGNED_BUNDLES),
  ...bundleCases(FRAME, UNSIGNED_BUNDLES),
];

test("the bundle normalizers and hashes answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "document/content_key_bundle.jsonl",
    [
      "normalizeUnsignedDocumentContentKeyBundle,",
      "normalizeSignedDocumentContentKeyBundle,",
      "computeDocumentContentKeyBundleHash, and the bytes a bundle's signature",
      "covers. Recorded from",
      "packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts",
      "at 30a318fc7, before the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [UNSIGNED]: (args: { bundle: unknown }) =>
        normalizeUnsignedDocumentContentKeyBundle(args.bundle),
      [SIGNED]: (args: { bundle: unknown }) =>
        normalizeSignedDocumentContentKeyBundle(args.bundle),
      [HASH]: (args: { bundle: SignedDocumentContentKeyBundle }) =>
        computeDocumentContentKeyBundleHash(args.bundle),
      [FRAME]: (args: { bundle: UnsignedDocumentContentKeyBundle }) =>
        bytesToHex(
          documentContentKeyBundleSigningInput(args.bundle).signingBytes,
        ),
    },
  );
});
