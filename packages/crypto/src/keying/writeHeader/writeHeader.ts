import { bytesToBase64 } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { sign } from "../../signing/sign";
import { hashHex, listArtifactBound, required } from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import {
  digestHex,
  recordArtifactBound,
  settleKeyingOutcome,
} from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { crossEvidence } from "../documentAccess/documentAccessWire";
import {
  type WriteHeaderEvidence,
  writeHeaderEvidence,
} from "./writeHeaderEvidence";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  type ContentRecordNonceDomain,
  makeVerifiedWriteHeader,
  type UnsignedWriteHeader,
  type VerifiedWriteHeader,
  type VerifyWriteHeaderInput,
  type WriteHeader,
} from "./writeHeaderTypes";

/*
 * Write headers are normalized, hashed, and verified by `@tearleads/core`.
 * What stays here is what the core does not do: signing with a private key,
 * and checking the signature the core names as an obligation.
 */

const NONCE_DOMAIN_BOUND = recordArtifactBound("content record nonce domain");

/**
 * A header is a record of ids and hashes and one list, of the manifests it
 * cites. A document's sync contract caps that list, at a header of about
 * 430 KiB; a blob header's is capped by its own request. Its bound is the
 * longest any keying request carries.
 */
const HEADER_BOUND = listArtifactBound("write header");

function fault(): never {
  throw new Error("@tearleads/core answered with a header that is none");
}

function text(value: unknown): string {
  return typeof value === "string" ? value : fault();
}

/** A header the core normalized, read from its canonical JSON of it. */
function headerFromJson(json: string): UnsignedWriteHeader & {
  signature: string | undefined;
} {
  const parsed: unknown = JSON.parse(json);
  if (!isPlainObject(parsed)) return fault();
  const {
    version,
    dependencyManifestHashes,
    objectKind,
    contentKeyEpoch,
    encryptionSuite,
    signature,
  } = parsed;
  if (
    version !== 1 ||
    !Array.isArray(dependencyManifestHashes) ||
    (objectKind !== "blob" && objectKind !== "document") ||
    typeof contentKeyEpoch !== "number" ||
    encryptionSuite !== CONTENT_RECORD_ENCRYPTION_SUITE
  ) {
    return fault();
  }
  const {
    organizationId,
    objectId,
    accessManifestHash,
    targetHash,
    contentRecordId,
    nonceDomainHash,
    metadataHash,
    ciphertextHash,
    writerUserId,
    writerDeviceId,
    writerKeyFingerprint,
    signedAt,
  } = parsed;
  return {
    version: 1,
    dependencyManifestHashes: dependencyManifestHashes.map(text),
    organizationId: text(organizationId),
    objectKind,
    objectId: text(objectId),
    accessManifestHash: text(accessManifestHash),
    contentKeyEpoch,
    targetHash: text(targetHash),
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: text(contentRecordId),
    nonceDomainHash: text(nonceDomainHash),
    metadataHash: text(metadataHash),
    ciphertextHash: text(ciphertextHash),
    writerUserId: text(writerUserId),
    writerDeviceId: text(writerDeviceId),
    writerKeyFingerprint: text(writerKeyFingerprint),
    signedAt: text(signedAt),
    signature: signature === undefined ? undefined : text(signature),
  };
}

/** A signed header the core normalized. */
function signedHeaderFromJson(json: string): WriteHeader {
  const { signature, ...header } = headerFromJson(json);
  return { ...header, signature: required(signature) };
}

/** What the core read of a header, or its refusal thrown. */
function readWriteHeader(header: unknown, signed: boolean) {
  const { outcome } = documentKeyingClient.readWriteHeader({
    header: encodeArtifactJson(header, HEADER_BOUND),
    signed,
  });
  return outcome.case === "value"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/**
 * The hash a write header commits to as its `nonceDomainHash`: the domain is
 * normalized and hashed by `@tearleads/core`, in one call.
 */
export async function computeContentRecordNonceDomainHash(
  domain: ContentRecordNonceDomain,
): Promise<string> {
  const { outcome } = documentKeyingClient.contentRecordNonceDomainHash({
    domain: encodeArtifactJson(domain, NONCE_DOMAIN_BOUND),
  });
  return digestHex(outcome);
}

/**
 * Signs a header: `@tearleads/core` normalizes it, holds it to the nonce
 * domain its own fields name, and answers with the bytes its signature
 * covers, in one call, and the private key signs them here.
 */
export async function signWriteHeader(
  header: UnsignedWriteHeader,
  signingPrivateKey: Uint8Array,
): Promise<WriteHeader> {
  const read = readWriteHeader(header, false);
  const { signature: _, ...normalizedHeader } = headerFromJson(read.header);
  const signature = sign(read.signingBytes, signingPrivateKey);

  return {
    ...normalizedHeader,
    signature: bytesToBase64(signature),
  };
}

/**
 * The hash of a signed header: the header is normalized and hashed by
 * `@tearleads/core`, in one call.
 */
export async function computeWriteHeaderHash(
  header: WriteHeader,
): Promise<string> {
  return hashHex(readWriteHeader(header, true).headerHash);
}

/**
 * A header is accepted only on a signature under its writer's key. The core
 * names that signature as its one obligation; an acceptance that named none,
 * or one under another key, is a fault in the core and never an acceptance.
 */
function assertSignatureChecked(
  obligations: readonly { readonly publicKey: Uint8Array }[],
  writerPublicKey: Uint8Array,
): void {
  const [obligation] = obligations;
  let sameKey =
    obligations.length === 1 &&
    obligation?.publicKey.length === writerPublicKey.length;
  for (let index = 0; sameKey && index < writerPublicKey.length; index += 1) {
    sameKey = obligation?.publicKey[index] === writerPublicKey[index];
  }
  if (!sameKey) {
    throw new Error(
      "@tearleads/core accepted a write header without its writer's signature",
    );
  }
}

/** An authorization's key targets, apart from its paths and their hashes. */
function splitAuthorization(
  authorization: WriteHeaderEvidence["documentAuthorization"],
) {
  if (!authorization) {
    return { targets: authorization, paths: undefined, hashes: undefined };
  }
  const {
    containers,
    chains,
    authorizingContainerPaths,
    pathHashes,
    principalPolicies,
    ...targets
  } = authorization;
  return {
    targets,
    paths: {
      containers,
      chains,
      authorizingContainerPaths,
      ...(principalPolicies === undefined ? {} : { principalPolicies }),
    },
    hashes: pathHashes,
  };
}

/**
 * A verification's evidence as the three values it crosses as: what the
 * caller expects and the verified key targets, the paths that authorize the
 * writer of a document and of a blob, and those paths' hashes where they
 * cross apart.
 */
function evidenceArtifacts({
  documentAuthorization,
  blobAuthorization,
  ...expected
}: WriteHeaderEvidence): [unknown, unknown, unknown] {
  const document = splitAuthorization(documentAuthorization);
  const blob = splitAuthorization(blobAuthorization);
  return [
    {
      ...expected,
      documentAuthorization: document.targets,
      blobAuthorization: blob.targets,
    },
    { document: document.paths, blob: blob.paths },
    document.hashes || blob.hashes
      ? { document: document.hashes, blob: blob.hashes }
      : undefined,
  ];
}

/**
 * Verifies a signed header, as `@tearleads/core` decides it in one call: its
 * fields, its nonce domain, its writer's fingerprint, what the caller
 * expects, and its writer's authorization through the committed key targets
 * and container paths. The core names the signature as its one obligation,
 * which is checked here, last, before the header is accepted.
 */
export async function verifyWriteHeader(
  input: VerifyWriteHeaderInput,
): Promise<KeyingVerificationResult<VerifiedWriteHeader>> {
  return runVerifier(async () => {
    const writerPublicKey = new Uint8Array(input.writerPublicKey);
    const header = encodeArtifactJson(input.header, HEADER_BOUND);
    const [evidence, paths, pathHashes] = crossEvidence(
      (write) => evidenceArtifacts(writeHeaderEvidence(input, write)),
      [header],
    );
    const response = documentKeyingClient.verifyWriteHeader({
      header,
      writerPublicKey,
      evidence,
      paths,
      pathHashes,
    });
    const read = required(
      await settleKeyingOutcome(response.obligations, response.outcome),
    );
    assertSignatureChecked(response.obligations, writerPublicKey);
    const verified = signedHeaderFromJson(read.header);
    const nonceDomain: ContentRecordNonceDomain = {
      version: 1,
      organizationId: verified.organizationId,
      objectKind: verified.objectKind,
      objectId: verified.objectId,
      contentKeyEpoch: verified.contentKeyEpoch,
      encryptionSuite: verified.encryptionSuite,
      contentRecordId: verified.contentRecordId,
    };
    return makeVerifiedWriteHeader({
      header: verified,
      headerHash: hashHex(read.headerHash),
      nonceDomain,
      nonceDomainHash: verified.nonceDomainHash,
    });
  });
}
