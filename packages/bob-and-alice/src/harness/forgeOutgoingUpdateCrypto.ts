import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  computeDocumentContentRecordCiphertextHash,
  computeDocumentContentRecordMetadataHash,
  computeDocumentContentRecordPlaintextHash,
  createAesGcmIv,
  DOCUMENT_CONTENT_RECORD_HKDF_SALT,
  DOCUMENT_ENCRYPTED_LORO_UPDATE_FORMAT,
  deriveDocumentContentKeyCommitment,
  type KeyingCanonicalJson,
  serializeKeyingCanonicalJson,
  signWriteHeader,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { ForgedSpanEntry } from "./engineDeviceTypes";

const TEXT_ENCODER = new TextEncoder();

function readField(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function readStr(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function readNum(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  return typeof val === "number" && Number.isSafeInteger(val) ? val : null;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function derivationPayload(input: {
  readonly contentKeyEpoch: number;
  readonly contentRecordId: string;
  readonly documentId: string;
  readonly organizationId: string;
}): Record<string, KeyingCanonicalJson> {
  return {
    contentKeyEpoch: input.contentKeyEpoch,
    contentRecordId: input.contentRecordId,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    objectId: input.documentId,
    objectKind: "document",
    organizationId: input.organizationId,
    version: 1,
  };
}

interface ParsedOriginalHeader {
  readonly accessManifestHash: string;
  readonly contentKeyEpoch: number;
  readonly dependencyManifestHashes: string[];
  readonly dependencyVersionVector: string;
  readonly documentId: string;
  readonly organizationId: string;
  readonly signedAt: string;
  readonly targetHash: string;
  readonly writerDeviceId: string;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

function parseOriginalHeader(
  original: Record<string, unknown>,
): ParsedOriginalHeader | null {
  const rawHeader = readField(original, "writeHeader");
  const origHeader = isPlainObject(rawHeader) ? rawHeader : null;
  if (!origHeader) return null;
  const organizationId = readStr(origHeader, "organizationId");
  const documentId = readStr(origHeader, "objectId");
  const accessManifestHash = readStr(origHeader, "accessManifestHash");
  const targetHash = readStr(origHeader, "targetHash");
  const writerUserId = readStr(origHeader, "writerUserId");
  const writerDeviceId = readStr(origHeader, "writerDeviceId");
  const writerKeyFingerprint = readStr(origHeader, "writerKeyFingerprint");
  const signedAt = readStr(origHeader, "signedAt");
  const contentKeyEpoch = readNum(origHeader, "contentKeyEpoch");
  const rawDepVv = readField(original, "dependencyVersionVector");
  const dependencyVersionVector =
    typeof rawDepVv === "string" ? rawDepVv : null;
  const rawDeps = readField(origHeader, "dependencyManifestHashes");
  if (
    !organizationId ||
    !documentId ||
    !accessManifestHash ||
    !targetHash ||
    !writerUserId ||
    !writerDeviceId ||
    !writerKeyFingerprint ||
    !signedAt ||
    contentKeyEpoch === null ||
    dependencyVersionVector === null ||
    !Array.isArray(rawDeps)
  ) {
    return null;
  }
  return {
    accessManifestHash,
    contentKeyEpoch,
    dependencyManifestHashes: rawDeps.filter(
      (entry): entry is string => typeof entry === "string",
    ),
    dependencyVersionVector,
    documentId,
    organizationId,
    signedAt,
    targetHash,
    writerDeviceId,
    writerKeyFingerprint,
    writerUserId,
  };
}

async function deriveContentRecordKeys(
  dek: Uint8Array,
  header: ParsedOriginalHeader,
  updateId: string,
) {
  const basePayload = derivationPayload({
    contentKeyEpoch: header.contentKeyEpoch,
    contentRecordId: updateId,
    documentId: header.documentId,
    organizationId: header.organizationId,
  });
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    toArrayBufferView(dek),
    "HKDF",
    false,
    ["deriveKey"],
  );
  const [commitment, nonceDomainHash, recordKey, macKey] = await Promise.all([
    deriveDocumentContentKeyCommitment({
      contentKey: dek,
      contentKeyEpoch: header.contentKeyEpoch,
      documentId: header.documentId,
    }),
    computeContentRecordNonceDomainHash({
      contentKeyEpoch: header.contentKeyEpoch,
      contentRecordId: updateId,
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      objectId: header.documentId,
      objectKind: "document",
      organizationId: header.organizationId,
      version: 1,
    }),
    crypto.subtle.deriveKey(
      {
        hash: "SHA-256",
        info: TEXT_ENCODER.encode(
          serializeKeyingCanonicalJson({
            domain: "tearleads.document.content-record-key-info",
            payload: basePayload,
          }),
        ),
        name: "HKDF",
        salt: DOCUMENT_CONTENT_RECORD_HKDF_SALT,
      },
      keyMaterial,
      { length: 256, name: "AES-GCM" },
      false,
      ["encrypt"],
    ),
    crypto.subtle.deriveKey(
      {
        hash: "SHA-256",
        info: TEXT_ENCODER.encode(
          serializeKeyingCanonicalJson({
            domain: "tearleads.document.content-record-plaintext-hash-key-info",
            payload: basePayload,
          }),
        ),
        name: "HKDF",
        salt: DOCUMENT_CONTENT_RECORD_HKDF_SALT,
      },
      keyMaterial,
      { hash: "SHA-256", length: 256, name: "HMAC" },
      false,
      ["sign"],
    ),
  ]);
  return { basePayload, commitment, macKey, nonceDomainHash, recordKey };
}

export async function encryptAndSignForgedUpdate(input: {
  readonly dek: Uint8Array;
  readonly forged: ForgedSpanEntry;
  readonly original: Record<string, unknown>;
  readonly signingPrivateKey: Uint8Array;
}): Promise<Record<string, unknown> | null> {
  const { dek, forged, original, signingPrivateKey } = input;
  const header = parseOriginalHeader(original);
  if (!header) return null;
  const plaintext = base64ToBytes(forged.updateData);
  const { basePayload, commitment, macKey, nonceDomainHash, recordKey } =
    await deriveContentRecordKeys(dek, header, forged.updateId);
  const plaintextHash = await computeDocumentContentRecordPlaintextHash(
    plaintext,
    macKey,
  );
  const metadataHash = await computeDocumentContentRecordMetadataHash({
    dependencyVersionVector: header.dependencyVersionVector,
    documentId: header.documentId,
    partialEndVersionVector: forged.end,
    partialStartVersionVector: forged.start,
    plaintextHash,
    updateId: forged.updateId,
  });
  const iv = createAesGcmIv();
  const aad = TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.document.content-record-aad",
      payload: { ...basePayload, metadataHash, nonceDomainHash },
    }),
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { additionalData: aad, iv, name: "AES-GCM" },
      recordKey,
      toArrayBufferView(plaintext),
    ),
  );
  const encryptedData = serializeKeyingCanonicalJson({
    ciphertext: bytesToBase64(ciphertext),
    contentKeyCommitment: commitment,
    contentKeyEpoch: header.contentKeyEpoch,
    contentRecordId: forged.updateId,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    format: DOCUMENT_ENCRYPTED_LORO_UPDATE_FORMAT,
    iv: bytesToBase64(iv),
    metadataHash,
    nonceDomainHash,
    version: 1,
  });
  const ciphertextHash =
    await computeDocumentContentRecordCiphertextHash(encryptedData);
  const writeHeader = await signWriteHeader(
    {
      accessManifestHash: header.accessManifestHash,
      ciphertextHash,
      contentKeyEpoch: header.contentKeyEpoch,
      contentRecordId: forged.updateId,
      dependencyManifestHashes: header.dependencyManifestHashes,
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      metadataHash,
      nonceDomainHash,
      objectId: header.documentId,
      objectKind: "document",
      organizationId: header.organizationId,
      signedAt: header.signedAt,
      targetHash: header.targetHash,
      version: 1,
      writerDeviceId: header.writerDeviceId,
      writerKeyFingerprint: header.writerKeyFingerprint,
      writerUserId: header.writerUserId,
    },
    signingPrivateKey,
  );
  return {
    ...original,
    encryptedData,
    partialEndVersionVector: forged.end,
    partialStartVersionVector: forged.start,
    plaintextHash,
    writeHeader,
  };
}
