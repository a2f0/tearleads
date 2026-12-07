import {
  createEnvelopeClient,
  type EnvelopeServiceClient,
} from "@tearleads/core";
import {
  BLOB_CHUNK_SIZE_BYTES,
  BLOB_ENCRYPTED_BYTES_FORMAT,
  BLOB_ENCRYPTED_BYTES_VERSION,
  type BlobEnvelopeV2Header,
  CONTENT_RECORD_ENCRYPTION_SUITE,
  type ContentKeyWrapBinding,
  DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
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
  serializeKeyingCanonicalJson,
  toFingerprint,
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

/**
 * `encryptWithDek` and `decryptWithDek` stay on WebCrypto, whose hardware AES
 * outruns the core's portable one, so these four stay `js`. Their Rust arm is
 * the comparison that decided it.
 */
async function symmetricSpecs(
  envelope: EnvelopeServiceClient,
): Promise<OperationSpec[]> {
  const dek = patternBytes(32, 17, 5);
  const small = patternBytes(SMALL_BYTES);
  const large = patternBytes(LARGE_BYTES, 61, 9);
  const sealedSmall = await encryptWithDek(small, dek);
  const sealedLarge = await encryptWithDek(large, dek);
  const coreSeal = (plaintext: Uint8Array, iv: Uint8Array) =>
    envelope.aesGcmSeal({ key: dek, iv, plaintext });
  const coreOpen = (sealed: { iv: Uint8Array; ciphertext: Uint8Array }) =>
    envelope.aesGcmOpen({ key: dek, ...sealed });
  crossCheck(
    sameBytes(await decryptWithDek(sealedSmall, dek), small) &&
      sameBytes(await decryptWithDek(sealedLarge, dek), large),
    "AES-256-GCM does not open what it sealed",
  );
  crossCheck(
    sameBytes(
      coreSeal(small, sealedSmall.iv).ciphertext,
      sealedSmall.ciphertext,
    ) && sameBytes(coreOpen(sealedLarge).plaintext, large),
    "AES-256-GCM differs between @tearleads/crypto and @tearleads/core",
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
      runRust: () => {
        coreSeal(small, sealedSmall.iv);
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
      runRust: () => {
        coreOpen(sealedSmall);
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
      runRust: () => {
        coreSeal(large, sealedLarge.iv);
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
      runRust: () => {
        coreOpen(sealedLarge);
      },
    },
  ];
}

async function recipientSpecs(
  envelope: EnvelopeServiceClient,
): Promise<OperationSpec[]> {
  const recipients = [kemPair(1), kemPair(2), kemPair(3)];
  const publicKeys = recipients.map((pair) => pair.publicKey);
  const lastSecretKey = recipients[2]?.secretKey ?? new Uint8Array();
  const payload = patternBytes(1024, 19, 2);
  const payloadKey = patternBytes(32, 29, 3);
  const iv = patternBytes(12, 5, 1);
  const sealed = await encryptForRecipients(payload, publicKeys);
  crossCheck(
    sameBytes(await decryptAsRecipient(sealed, lastSecretKey), payload),
    "a recipient cannot open an envelope encrypted to it",
  );
  const coreRecipients = sealed.recipients.map((recipient) => ({
    keyFingerprint: recipient.keyFingerprint,
    kemCiphertext: recipient.kemCipherText,
    wrappedKey: recipient.wrappedKey,
  }));
  const coreDecrypt = () => {
    const { dek } = envelope.unwrapDek({
      recipients: coreRecipients,
      secretKey: lastSecretKey,
    });
    return envelope.aesGcmOpen({
      key: dek,
      iv: sealed.iv,
      ciphertext: sealed.ciphertext,
    }).plaintext;
  };
  crossCheck(
    sameBytes(coreDecrypt(), payload),
    "@tearleads/core cannot open an envelope @tearleads/crypto encrypted",
  );
  return [
    {
      id: "envelope.encrypt-for-recipients-3",
      group: "Recipient envelopes",
      label: "Encrypt 1 KB for 3 ML-KEM-1024 recipients",
      iterationsPerSample: 150,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await encryptForRecipients(payload, publicKeys);
      },
      runRust: () => {
        envelope.aesGcmSeal({ key: payloadKey, iv, plaintext: payload });
        envelope.wrapDek({
          dek: payloadKey,
          recipients: publicKeys.map((publicKey) => ({ publicKey })),
        });
      },
    },
    {
      id: "envelope.decrypt-as-recipient",
      group: "Recipient envelopes",
      label: "Decrypt 1 KB as one of 3 recipients",
      iterationsPerSample: 300,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await decryptAsRecipient(sealed, lastSecretKey);
      },
      runRust: () => {
        coreDecrypt();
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

const CONTENT_KEY_BINDING: ContentKeyWrapBinding & {
  readonly kind: "Document";
} = {
  kind: "Document",
  objectId: "document-benchmark",
  contentKeyEpoch: 2,
  containerId: "container-benchmark",
  containerKeyEpochId: "tearleads.container-kek.v1.sha256:benchmark",
};

/**
 * The content-key wrap through `@tearleads/core` directly, bound to the
 * associated data `@tearleads/crypto` builds for `CONTENT_KEY_BINDING`.
 */
async function coreContentKeyArms(
  envelope: EnvelopeServiceClient,
  input: {
    readonly containerKek: Uint8Array;
    readonly containerKeyPublicKey: string;
    readonly contentKey: Uint8Array;
  },
): Promise<{ readonly wrap: () => void; readonly unwrap: () => void }> {
  const binding = CONTENT_KEY_BINDING;
  const publicKey = new Uint8Array(
    Buffer.from(input.containerKeyPublicKey, "base64"),
  );
  const associatedData = new TextEncoder().encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.content-key-kem-wrap.aad",
      payload: {
        version: 1,
        suite: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
        objectId: binding.objectId,
        contentKeyEpoch: binding.contentKeyEpoch,
        containerId: binding.containerId,
        containerKeyEpochId: binding.containerKeyEpochId,
        containerKeyPublicKeyFingerprint: await toFingerprint(publicKey),
      },
    }),
  );
  const wrapTo = (wrapPublicKey: Uint8Array) =>
    envelope.wrapContentKey({
      publicKey: wrapPublicKey,
      contentKey: input.contentKey,
      associatedData,
    });
  const wrappedByCore = wrapTo(publicKey);
  crossCheck(
    sameBytes(
      await unwrapContentKeyFromContainerKek({
        binding,
        containerKek: input.containerKek,
        envelope: {
          wrappedKey: base64(wrappedByCore.wrappedKey),
          wrappingMetadata: {
            suite: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
            kemCipherText: base64(wrappedByCore.kemCiphertext),
          },
        },
      }),
      input.contentKey,
    ),
    "@tearleads/crypto cannot unwrap a content key @tearleads/core wrapped",
  );
  // The container's secret key never leaves `@tearleads/crypto`, so the Rust
  // unwrap arm opens a wrap sealed to a key pair of the suite's own.
  const ownPair = kemPair(7);
  const wrappedToOwnPair = wrapTo(ownPair.publicKey);
  const unwrap = () =>
    envelope.unwrapContentKey({
      secretKey: ownPair.secretKey,
      kemCiphertext: wrappedToOwnPair.kemCiphertext,
      wrappedKey: wrappedToOwnPair.wrappedKey,
      associatedData,
    });
  crossCheck(
    sameBytes(unwrap().contentKey, input.contentKey),
    "@tearleads/core cannot unwrap a content key it wrapped",
  );
  return {
    wrap: () => {
      wrapTo(publicKey);
    },
    unwrap: () => {
      unwrap();
    },
  };
}

async function contentKeySpecs(
  envelope: EnvelopeServiceClient,
): Promise<OperationSpec[]> {
  const containerKek = patternBytes(32, 11, 8);
  const contentKey = patternBytes(32, 3, 42);
  const binding = CONTENT_KEY_BINDING;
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
  const core = await coreContentKeyArms(envelope, {
    containerKek,
    containerKeyPublicKey,
    contentKey,
  });
  return [
    {
      id: "envelope.content-key-wrap",
      group: "ML-KEM content-key envelope",
      label: "Wrap a content key to a container public key",
      iterationsPerSample: 300,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await wrapContentKeyToContainerPublicKey({
          binding,
          containerKeyPublicKey,
          contentKey,
        });
      },
      runRust: core.wrap,
    },
    {
      id: "envelope.content-key-unwrap",
      group: "ML-KEM content-key envelope",
      label: "Unwrap a content key with the container KEK",
      iterationsPerSample: 180,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await unwrapContentKeyFromContainerKek({
          binding,
          containerKek,
          envelope: wrapped,
          expectedContainerKeyPublicKey: containerKeyPublicKey,
        });
      },
      runRust: core.unwrap,
    },
  ];
}

/**
 * Slice 1C: the ML-KEM-1024 key wraps run on `EnvelopeService`. Payload
 * AES-256-GCM stays on WebCrypto, and envelope framing has no Rust arm:
 * carrying a header or an update into the core and back costs as much as
 * encoding or parsing it in JavaScript does.
 */
export const envelopeSuite: BenchmarkSuite = {
  id: "envelope",
  label: "Symmetric encryption and envelopes",
  async prepare({ transport }) {
    const envelope = createEnvelopeClient(transport);
    return [
      ...(await symmetricSpecs(envelope)),
      ...(await recipientSpecs(envelope)),
      ...framingSpecs(),
      ...(await contentKeySpecs(envelope)),
    ];
  },
};
