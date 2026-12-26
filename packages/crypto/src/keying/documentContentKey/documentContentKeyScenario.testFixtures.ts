import { expect } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import type { KeyingVerificationCode } from "../core/verificationError";
import { verifyDocumentContentKeyBundle } from "./documentContentKeyBundle";
import type { makeEpoch2BundleFixture } from "./documentContentKeyBundle.testFixtures";
import {
  deriveDocumentContentKeyArtifactSealKey,
  deriveDocumentContentKeyCommitment,
} from "./documentContentKeyCommitment";
import { verifyDocumentContentKeyKeyringEntry } from "./documentContentKeyKeyring";
import { createDocumentContentKeyPredecessorBridge } from "./documentContentKeyPredecessor";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  type DocumentContentKeyKeyring,
  type VerifiedDocumentContentKeyKeyringEntry,
} from "./documentContentKeyTypes";

export function flipFirstBase64Byte(encoded: string): string {
  const bytes = base64ToBytes(encoded);
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return bytesToBase64(bytes);
}

export type Epoch2BundleFixture = Awaited<
  ReturnType<typeof makeEpoch2BundleFixture>
>;
export type VerifyBundleInput = Parameters<
  typeof verifyDocumentContentKeyBundle
>[0];

export function makeDocumentKeyCommitment(
  documentId: string,
  contentKeyEpoch: number,
  contentKey: Uint8Array,
): Promise<string> {
  return deriveDocumentContentKeyCommitment({
    contentKey,
    contentKeyEpoch,
    documentId,
  });
}

export async function makeVerifiedKeyringEntry(input: {
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  readonly keyMaterial: Uint8Array;
  readonly contentKeyCommitment?: string;
  readonly expectedCommitment?: string;
}): Promise<VerifiedDocumentContentKeyKeyringEntry> {
  const contentKeyCommitment =
    input.contentKeyCommitment ??
    (await makeDocumentKeyCommitment(
      input.documentId,
      input.contentKeyEpoch,
      input.keyMaterial,
    ));
  return verifyDocumentContentKeyKeyringEntry({
    documentId: input.documentId,
    entry: {
      contentKeyEpoch: input.contentKeyEpoch,
      contentKeyCommitment,
      keyMaterial: input.keyMaterial,
    },
    expectedCommitment: input.expectedCommitment ?? contentKeyCommitment,
  });
}

export async function makePredecessorBridgeFixture(input: {
  readonly documentId: string;
  readonly predecessorContentKey: Uint8Array;
  readonly predecessorEpoch?: number;
  readonly predecessorCommitment?: string;
  readonly successorContentKey: Uint8Array;
  readonly successorEpoch?: number;
  readonly successorCommitment?: string;
}) {
  const predecessorEpoch = input.predecessorEpoch ?? 1;
  const successorEpoch = input.successorEpoch ?? predecessorEpoch + 1;
  const [predecessorCommitment, successorCommitment] = await Promise.all([
    input.predecessorCommitment !== undefined
      ? Promise.resolve(input.predecessorCommitment)
      : makeDocumentKeyCommitment(
          input.documentId,
          predecessorEpoch,
          input.predecessorContentKey,
        ),
    input.successorCommitment !== undefined
      ? Promise.resolve(input.successorCommitment)
      : makeDocumentKeyCommitment(
          input.documentId,
          successorEpoch,
          input.successorContentKey,
        ),
  ]);
  const bridge = await createDocumentContentKeyPredecessorBridge({
    documentId: input.documentId,
    predecessorContentKey: input.predecessorContentKey,
    predecessorEpoch,
    predecessorCommitment,
    successorContentKey: input.successorContentKey,
    successorEpoch,
    successorCommitment,
  });
  return { bridge, predecessorCommitment, successorCommitment };
}

export async function sealRawDocumentKeyringFixture(input: {
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyCommitment: string;
  readonly successorContentKey: Uint8Array;
  readonly plaintext: Uint8Array;
}): Promise<DocumentContentKeyKeyring> {
  const {
    documentId,
    contentKeyEpoch,
    contentKeyCommitment,
    successorContentKey,
    plaintext,
  } = input;
  const header = {
    version: 1 as const,
    sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
    documentId,
    contentKeyEpoch,
    contentKeyCommitment,
  };
  const aad = new TextEncoder().encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.document-content-key-keyring.aad",
      payload: header,
    }),
  );
  const sealKey = deriveDocumentContentKeyArtifactSealKey({
    contentKey: successorContentKey,
    contentKeyEpoch,
    documentId,
    purpose: "keyring",
  });
  const { iv, ciphertext } = await encryptWithDek(plaintext, sealKey, aad);
  return {
    ...header,
    iv: bytesToBase64(iv),
    sealed: bytesToBase64(ciphertext),
  };
}

export function createBundleVerifyInput(input: {
  readonly bundle: VerifyBundleInput["bundle"];
  readonly signerPublicKey: Uint8Array;
  readonly documentId: string;
  readonly organizationId: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyCommitment: string;
  readonly linkSetManifestHash: string;
  readonly openingContainerManifestHashes: readonly string[];
  readonly authorizingManifestHashes?: readonly string[];
  readonly predecessorCommitment?: string;
  readonly predecessorBridge: VerifyBundleInput["predecessorBridge"];
  readonly sealedKeyring: VerifyBundleInput["sealedKeyring"];
}): VerifyBundleInput {
  return {
    bundle: input.bundle,
    signerPublicKey: input.signerPublicKey,
    expectedDocumentId: input.documentId,
    expectedOrganizationId: input.organizationId,
    expectedContentKeyEpoch: input.contentKeyEpoch,
    expectedContentKeyCommitment: input.contentKeyCommitment,
    expectedLinkSetManifestHash: input.linkSetManifestHash,
    expectedOpeningContainerManifestHashes:
      input.openingContainerManifestHashes,
    ...(input.authorizingManifestHashes !== undefined
      ? { expectedAuthorizingManifestHashes: input.authorizingManifestHashes }
      : {}),
    ...(input.predecessorCommitment !== undefined
      ? { expectedPredecessorCommitment: input.predecessorCommitment }
      : {}),
    expectedSignerUserId: "user-alice",
    expectedSignerDeviceId: "device-alice-1",
    predecessorBridge: input.predecessorBridge,
    sealedKeyring: input.sealedKeyring,
  };
}

export function createEpoch2BundleVerifyInput(
  fx: Epoch2BundleFixture,
  options: {
    readonly includeAuthorizing?: boolean;
    readonly includePredecessorCommitment?: boolean;
  } = {},
): VerifyBundleInput {
  return createBundleVerifyInput({
    bundle: fx.signed,
    signerPublicKey: fx.signer.signingPublicKey,
    documentId: fx.documentId,
    organizationId: fx.organizationId,
    contentKeyEpoch: 2,
    contentKeyCommitment: fx.commitment2,
    linkSetManifestHash: fx.linkSetManifestHash,
    openingContainerManifestHashes: fx.openingContainerManifestHashes,
    ...(options.includeAuthorizing
      ? { authorizingManifestHashes: fx.authorizingManifestHashes }
      : {}),
    ...(options.includePredecessorCommitment
      ? { predecessorCommitment: fx.commitment1 }
      : {}),
    predecessorBridge: fx.bridge,
    sealedKeyring: fx.keyring,
  });
}

export async function expectBundleRejectsWithCode(
  input: VerifyBundleInput,
  code: KeyingVerificationCode,
  name?: string,
): Promise<void> {
  const result = await verifyDocumentContentKeyBundle(input);
  expect(result.ok, name).toBe(false);
  if (!result.ok) {
    expect(result.error.code, name).toBe(code);
  }
}
