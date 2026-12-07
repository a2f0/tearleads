import {
  BLOB_CHUNK_SIZE_BYTES,
  BLOB_ENCRYPTED_BYTES_FORMAT,
  BLOB_ENCRYPTED_BYTES_VERSION,
  type BlobEnvelopeV2Header,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  type ContentKeyWrapBinding,
  DOCUMENT_ENCRYPTED_LORO_UPDATE_FORMAT,
  decryptAsRecipient,
  decryptWithDek,
  deriveContainerKekWrappingPublicKey,
  encodeBlobEnvelopeV2Header,
  encryptForRecipients,
  encryptWithDek,
  generateKemKeyPair,
  joinBlobPartBytes,
  parseBlobEnvelopeV2,
  parseDocumentEncryptedUpdate,
  unwrapContentKeyFromContainerKek,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  patternBytes,
  sameBytes,
} from "../suite";

const AES_GCM_TAG_BYTES = 16;
const SMALL_BYTES = 4 * 1024;
const LARGE_BYTES = 1024 * 1024;
const BLOB_BYTES = 64 * 1024;

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function kemPair(seedOffset: number) {
  return generateKemKeyPair(patternBytes(64, 23, seedOffset));
}

async function symmetricSpecs(): Promise<OperationSpec[]> {
  const dek = patternBytes(32, 17, 5);
  const small = patternBytes(SMALL_BYTES);
  const large = patternBytes(LARGE_BYTES, 61, 9);
  const sealedSmall = await encryptWithDek(small, dek);
  const sealedLarge = await encryptWithDek(large, dek);
  crossCheck(
    sameBytes(await decryptWithDek(sealedSmall, dek), small) &&
      sameBytes(await decryptWithDek(sealedLarge, dek), large),
    "AES-256-GCM does not open what it sealed",
  );
  return [
    {
      id: "envelope.aes-gcm-seal-4kb",
      group: "AES-256-GCM",
      label: "AES-256-GCM seal (4 KB)",
      iterationsPerSample: 4500,
      activeBackend: "js",
      runActive: async () => {
        await encryptWithDek(small, dek);
      },
    },
    {
      id: "envelope.aes-gcm-open-4kb",
      group: "AES-256-GCM",
      label: "AES-256-GCM open (4 KB)",
      iterationsPerSample: 4500,
      activeBackend: "js",
      runActive: async () => {
        await decryptWithDek(sealedSmall, dek);
      },
    },
    {
      id: "envelope.aes-gcm-seal-1mb",
      group: "AES-256-GCM",
      label: "AES-256-GCM seal (1 MiB)",
      iterationsPerSample: 180,
      activeBackend: "js",
      runActive: async () => {
        await encryptWithDek(large, dek);
      },
    },
    {
      id: "envelope.aes-gcm-open-1mb",
      group: "AES-256-GCM",
      label: "AES-256-GCM open (1 MiB)",
      iterationsPerSample: 180,
      activeBackend: "js",
      runActive: async () => {
        await decryptWithDek(sealedLarge, dek);
      },
    },
  ];
}

async function recipientSpecs(): Promise<OperationSpec[]> {
  const recipients = [kemPair(1), kemPair(2), kemPair(3)];
  const publicKeys = recipients.map((pair) => pair.publicKey);
  const lastSecretKey = recipients[2]?.secretKey ?? new Uint8Array();
  const payload = patternBytes(1024, 19, 2);
  const envelope = await encryptForRecipients(payload, publicKeys);
  crossCheck(
    sameBytes(await decryptAsRecipient(envelope, lastSecretKey), payload),
    "a recipient cannot open an envelope encrypted to it",
  );
  return [
    {
      id: "envelope.encrypt-for-recipients-3",
      group: "Recipient envelopes",
      label: "Encrypt 1 KB for 3 ML-KEM-1024 recipients",
      iterationsPerSample: 150,
      activeBackend: "js",
      runActive: async () => {
        await encryptForRecipients(payload, publicKeys);
      },
    },
    {
      id: "envelope.decrypt-as-recipient",
      group: "Recipient envelopes",
      label: "Decrypt 1 KB as one of 3 recipients",
      iterationsPerSample: 300,
      activeBackend: "js",
      runActive: async () => {
        await decryptAsRecipient(envelope, lastSecretKey);
      },
    },
  ];
}

function framingSpecs(): OperationSpec[] {
  const iv = patternBytes(12, 5, 1);
  const blobHeader: BlobEnvelopeV2Header = {
    blobId: "11111111-1111-4111-8111-111111111111",
    byteLength: BLOB_BYTES,
    chunkCount: 1,
    chunkSize: BLOB_CHUNK_SIZE_BYTES,
    contentKeyEpoch: 1,
    contentRecordId: "22222222-2222-4222-8222-222222222222",
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    format: BLOB_ENCRYPTED_BYTES_FORMAT,
    iv: base64(iv),
    metadataHash: "a".repeat(64),
    nonceDomainHash: "b".repeat(64),
    version: BLOB_ENCRYPTED_BYTES_VERSION,
  };
  const blobBytes = joinBlobPartBytes(
    encodeBlobEnvelopeV2Header(blobHeader),
    patternBytes(BLOB_BYTES + AES_GCM_TAG_BYTES, 41, 6),
  );
  const parsedBlob = parseBlobEnvelopeV2(blobBytes);
  crossCheck(
    parsedBlob.byteLength === BLOB_BYTES &&
      parsedBlob.chunks.length === 1 &&
      sameBytes(parsedBlob.iv, iv),
    "a blob envelope does not parse back to the header it was framed with",
  );

  const updateCiphertext = patternBytes(SMALL_BYTES + AES_GCM_TAG_BYTES, 7, 4);
  const documentUpdate = JSON.stringify({
    ciphertext: base64(updateCiphertext),
    contentKeyCommitment: "ab".repeat(32),
    contentKeyEpoch: 2,
    contentRecordId: "33333333-3333-4333-8333-333333333333",
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    format: DOCUMENT_ENCRYPTED_LORO_UPDATE_FORMAT,
    iv: base64(iv),
    metadataHash: "c".repeat(64),
    nonceDomainHash: "d".repeat(64),
    version: 1,
  });
  crossCheck(
    sameBytes(
      parseDocumentEncryptedUpdate(documentUpdate).ciphertext,
      updateCiphertext,
    ),
    "a document update envelope does not parse back to its ciphertext",
  );

  return [
    {
      id: "envelope.blob-v2-header-encode",
      group: "Blob envelope V2",
      label: "Blob envelope header encode",
      iterationsPerSample: 24000,
      activeBackend: "js",
      runActive: () => {
        encodeBlobEnvelopeV2Header(blobHeader);
      },
    },
    {
      id: "envelope.blob-v2-parse-64kb",
      group: "Blob envelope V2",
      label: "Blob envelope parse (64 KB, one chunk)",
      iterationsPerSample: 9000,
      activeBackend: "js",
      runActive: () => {
        parseBlobEnvelopeV2(blobBytes);
      },
    },
    {
      id: "envelope.document-update-parse-4kb",
      group: "Document update",
      label: "Document encrypted update parse (4 KB)",
      iterationsPerSample: 12000,
      activeBackend: "js",
      runActive: () => {
        parseDocumentEncryptedUpdate(documentUpdate);
      },
    },
  ];
}

async function contentKeySpecs(): Promise<OperationSpec[]> {
  const containerKek = patternBytes(32, 11, 8);
  const contentKey = patternBytes(32, 3, 42);
  const binding: ContentKeyWrapBinding & { readonly kind: "Document" } = {
    kind: "Document",
    objectId: "document-benchmark",
    contentKeyEpoch: 2,
    containerId: "container-benchmark",
    containerKeyEpochId: "tearleads.container-kek.v1.sha256:benchmark",
  };
  const containerKeyPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId: binding.containerId,
    keyMaterial: containerKek,
  });
  const wrapped = await wrapContentKeyToContainerPublicKey({
    binding,
    containerKeyPublicKey,
    contentKey,
  });
  crossCheck(
    sameBytes(
      await unwrapContentKeyFromContainerKek({
        binding,
        containerKek,
        envelope: wrapped,
        expectedContainerKeyPublicKey: containerKeyPublicKey,
      }),
      contentKey,
    ),
    "a content key does not unwrap from the container KEK it was wrapped to",
  );
  return [
    {
      id: "envelope.content-key-wrap",
      group: "ML-KEM content-key envelope",
      label: "Wrap a content key to a container public key",
      iterationsPerSample: 300,
      activeBackend: "js",
      runActive: async () => {
        await wrapContentKeyToContainerPublicKey({
          binding,
          containerKeyPublicKey,
          contentKey,
        });
      },
    },
    {
      id: "envelope.content-key-unwrap",
      group: "ML-KEM content-key envelope",
      label: "Unwrap a content key with the container KEK",
      iterationsPerSample: 180,
      activeBackend: "js",
      runActive: async () => {
        await unwrapContentKeyFromContainerKek({
          binding,
          containerKek,
          envelope: wrapped,
          expectedContainerKeyPublicKey: containerKeyPublicKey,
        });
      },
    },
  ];
}

/** Slice 1C: AES-256-GCM, recipient wraps, and binary envelopes behind `EnvelopeService`. */
export const envelopeSuite: BenchmarkSuite = {
  id: "envelope",
  label: "Symmetric encryption and envelopes",
  async prepare() {
    return [
      ...(await symmetricSpecs()),
      ...(await recipientSpecs()),
      ...framingSpecs(),
      ...(await contentKeySpecs()),
    ];
  },
};
