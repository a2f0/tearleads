import { bytesToBase64 } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  isMlKem1024PublicKey,
  ML_KEM1024_CIPHERTEXT_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
} from "../encapsulation/generateKeyPair";
import { deriveContainerKekWrappingKeyPair } from "../keying/containerKek/containerKekWrapping";
import {
  BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
  DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
} from "../keying/containerKek/contentKeyTargetTypes";
import { serializeKeyingCanonicalJson } from "../keying/core/canonical";
import { assertExactKeys } from "../keying/core/shared";
import { decodeCanonicalBase64 } from "../primitives/canonicalBase64";
import { toFingerprint } from "../primitives/fingerprint";
import { pqcClient } from "../primitives/pqcClient";
import {
  AES_256_KEY_BYTES,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
} from "../primitives/symmetric";
import {
  ContentKeyEnvelopeError,
  type ContentKeyEnvelopeKind,
  type ContentKeyEnvelopeOrigin,
  type ContentKeyWrapBinding,
} from "./contentKeyEnvelope";

const TEXT_ENCODER = new TextEncoder();
const KEM_WRAP_HKDF_SALT = TEXT_ENCODER.encode(
  "tearleads.content-key-kem-wrap.hkdf-salt.v1",
);

export type MlKemContentKeyWrapSuite =
  | typeof BLOB_CONTENT_KEY_KEM_WRAP_SUITE
  | typeof DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE;

const ML_KEM_CONTENT_KEY_WRAP_SUITES = {
  Blob: BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
  Document: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
} as const;

export type MlKemContentKeyWrapSuiteForKind<
  TKind extends ContentKeyEnvelopeKind,
> = (typeof ML_KEM_CONTENT_KEY_WRAP_SUITES)[TKind];

export type MlKemContentKeyWrappingMetadata<
  TKind extends ContentKeyEnvelopeKind = ContentKeyEnvelopeKind,
> = {
  readonly kemCipherText: string;
  readonly suite: MlKemContentKeyWrapSuiteForKind<TKind>;
};

export interface MlKemContentKeyWrapEnvelope<
  TKind extends ContentKeyEnvelopeKind = ContentKeyEnvelopeKind,
> {
  readonly wrappedKey: string;
  readonly wrappingMetadata: MlKemContentKeyWrappingMetadata<TKind>;
}

function decodeFixedCanonicalBase64(
  value: string,
  size: number,
  label: string,
): Uint8Array {
  return decodeCanonicalBase64({
    value,
    label,
    expectedBytes: size,
    onError: (message, cause) => {
      throw new ContentKeyEnvelopeError(
        message,
        cause !== undefined ? { cause } : undefined,
      );
    },
  });
}

function decodeContainerPublicKeyBytes(
  value: string,
  kind: ContentKeyEnvelopeKind,
): Uint8Array {
  const bytes = decodeFixedCanonicalBase64(
    value,
    ML_KEM1024_PUBLIC_KEY_BYTES,
    `${kind} container public key`,
  );
  if (!isMlKem1024PublicKey(bytes)) {
    throw new ContentKeyEnvelopeError(
      `${kind} content-key target container public key is invalid`,
    );
  }
  return bytes;
}

function assertValidBinding(binding: ContentKeyWrapBinding): void {
  if (
    binding.objectId.length === 0 ||
    binding.containerId.length === 0 ||
    binding.containerKeyEpochId.length === 0 ||
    !Number.isInteger(binding.contentKeyEpoch) ||
    binding.contentKeyEpoch < 1
  ) {
    throw new ContentKeyEnvelopeError(
      `${binding.kind} content-key wrap binding is invalid`,
    );
  }
}

/**
 * Canonical AAD and HKDF info for a public-key content-key wrap. Binds the
 * wrapped DEK to its object kind, object id, content-key epoch, container
 * target epoch, and container wrapping public key fingerprint so a server can
 * never replay or transplant a wrap across objects, epochs, or containers.
 */
function mlKemContentKeyWrapAssociatedData(
  binding: ContentKeyWrapBinding,
  containerKeyPublicKeyFingerprint: string,
): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.content-key-kem-wrap.aad",
      payload: {
        version: 1,
        suite: ML_KEM_CONTENT_KEY_WRAP_SUITES[binding.kind],
        objectId: binding.objectId,
        contentKeyEpoch: binding.contentKeyEpoch,
        containerId: binding.containerId,
        containerKeyEpochId: binding.containerKeyEpochId,
        containerKeyPublicKeyFingerprint,
      },
    }),
  );
}

async function deriveKemAesWrappingKey(
  sharedSecret: Uint8Array,
  info: Uint8Array<ArrayBuffer>,
  usage: "decrypt" | "encrypt",
): Promise<CryptoKey> {
  const secretCopy = sharedSecret.slice();
  let hkdfKey: CryptoKey;
  try {
    hkdfKey = await crypto.subtle.importKey("raw", secretCopy, "HKDF", false, [
      "deriveBits",
    ]);
  } finally {
    secretCopy.fill(0);
  }
  const keyBits = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: KEM_WRAP_HKDF_SALT,
        info,
      },
      hkdfKey,
      AES_256_KEY_BYTES * 8,
    ),
  );
  try {
    return await crypto.subtle.importKey("raw", keyBits, "AES-GCM", false, [
      usage,
    ]);
  } finally {
    keyBits.fill(0);
  }
}

/** Checks public ML-KEM envelope structure; authentication still needs the container KEK. */
export function decodeMlKemContentKeyEnvelope<
  TKind extends ContentKeyEnvelopeKind,
>(input: {
  readonly envelope: {
    readonly wrappedKey: string;
    readonly wrappingMetadata?: unknown;
  };
  readonly kind: TKind;
  readonly origin: ContentKeyEnvelopeOrigin;
}): {
  readonly kemCipherText: Uint8Array;
  readonly suite: MlKemContentKeyWrapSuiteForKind<TKind>;
  readonly wrappedKey: Uint8Array;
} {
  const label = `${input.kind} content-key target`;
  const raw = input.envelope.wrappingMetadata;
  if (!isPlainObject(raw)) {
    throw new ContentKeyEnvelopeError(`${label} is missing wrap metadata`);
  }
  if (input.origin === "submission") {
    try {
      assertExactKeys(raw, ["kemCipherText", "suite"], label);
    } catch (error) {
      throw new ContentKeyEnvelopeError(
        `${label} metadata must contain exactly suite and kemCipherText`,
        { cause: error },
      );
    }
  }
  const expectedSuite = ML_KEM_CONTENT_KEY_WRAP_SUITES[input.kind];
  if (Reflect.get(raw, "suite") !== expectedSuite) {
    throw new ContentKeyEnvelopeError(`${label} uses an unknown suite`);
  }
  const kemCipherText = Reflect.get(raw, "kemCipherText");
  if (typeof kemCipherText !== "string") {
    throw new ContentKeyEnvelopeError(`${label} is missing a KEM ciphertext`);
  }
  return {
    suite: expectedSuite,
    kemCipherText: decodeFixedCanonicalBase64(
      kemCipherText,
      ML_KEM1024_CIPHERTEXT_BYTES,
      `${label} KEM ciphertext`,
    ),
    wrappedKey: decodeFixedCanonicalBase64(
      input.envelope.wrappedKey,
      AES_256_KEY_BYTES + AES_GCM_TAG_BYTES,
      `${label} wrapped key`,
    ),
  };
}

/**
 * Seal a 32-byte document or blob content key to a container's verified
 * ML-KEM-1024 public key (`containerKeyPublicKey`) without needing the
 * container's secret KEK (#3588 Option 2B).
 */
export async function wrapContentKeyToContainerPublicKey<
  TKind extends ContentKeyEnvelopeKind,
>(input: {
  readonly binding: ContentKeyWrapBinding & { readonly kind: TKind };
  readonly containerKeyPublicKey: string;
  readonly contentKey: Uint8Array;
}): Promise<MlKemContentKeyWrapEnvelope<TKind>> {
  assertValidBinding(input.binding);
  if (input.contentKey.byteLength !== AES_256_KEY_BYTES) {
    throw new ContentKeyEnvelopeError(
      `${input.binding.kind} content key must be ${AES_256_KEY_BYTES} bytes`,
    );
  }
  const publicKeyBytes = decodeContainerPublicKeyBytes(
    input.containerKeyPublicKey,
    input.binding.kind,
  );
  const publicKeyFingerprint = await toFingerprint(publicKeyBytes);
  const aad = mlKemContentKeyWrapAssociatedData(
    input.binding,
    publicKeyFingerprint,
  );
  const { ciphertext: kemCipherText, sharedSecret } =
    pqcClient.mlKem1024Encapsulate({ publicKey: publicKeyBytes });
  try {
    const wrappingKey = await deriveKemAesWrappingKey(
      sharedSecret,
      aad,
      "encrypt",
    );
    const iv = kemCipherText.slice(0, AES_GCM_IV_BYTES);
    const wrappedBytes = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad },
        wrappingKey,
        input.contentKey.slice(),
      ),
    );
    return {
      wrappedKey: bytesToBase64(wrappedBytes),
      wrappingMetadata: {
        suite: ML_KEM_CONTENT_KEY_WRAP_SUITES[input.binding.kind],
        kemCipherText: bytesToBase64(kemCipherText),
      },
    };
  } finally {
    sharedSecret.fill(0);
  }
}

/**
 * Open a public-key content-key wrap using the target container's KEK.
 * Re-derives the container's ML-KEM-1024 decapsulation key deterministically
 * from `(binding.containerId, containerKek)` and authenticates the exact
 * binding as both HKDF info and AES-GCM associated data.
 *
 * Security note: ML-KEM-1024 wrapping provides confidentiality and target
 * binding, not sender authentication — anyone who knows the container's public
 * key (including the server) can construct a syntactically valid envelope for
 * an arbitrary key. Callers must therefore verify payload/key integrity
 * outside the wrap: documents check the unwrapped DEK against the epoch's
 * `contentKeyCommitment` (and surrounding signed write header / manifest /
 * bundle), while blobs — which carry no key commitment — rely on the
 * writer-signed `WriteHeader` (`ciphertextHash`) plus AEAD chunk decryption
 * so a server-forged wrap causes an availability failure rather than a
 * plaintext forgery.
 */
export async function unwrapContentKeyFromContainerKek(input: {
  readonly binding: ContentKeyWrapBinding;
  readonly containerKek: Uint8Array;
  readonly envelope: {
    readonly wrappedKey: string;
    readonly wrappingMetadata?: unknown;
  };
  readonly expectedContainerKeyPublicKey?: string | undefined;
  readonly origin?: ContentKeyEnvelopeOrigin | undefined;
}): Promise<Uint8Array> {
  assertValidBinding(input.binding);
  if (input.containerKek.byteLength !== AES_256_KEY_BYTES) {
    throw new ContentKeyEnvelopeError(
      `${input.binding.kind} container KEK must be ${AES_256_KEY_BYTES} bytes`,
    );
  }
  const decoded = decodeMlKemContentKeyEnvelope({
    envelope: input.envelope,
    kind: input.binding.kind,
    origin: input.origin ?? "stored",
  });
  const pair = await deriveContainerKekWrappingKeyPair({
    containerId: input.binding.containerId,
    keyMaterial: input.containerKek,
  });
  try {
    if (input.expectedContainerKeyPublicKey !== undefined) {
      decodeContainerPublicKeyBytes(
        input.expectedContainerKeyPublicKey,
        input.binding.kind,
      );
      if (
        bytesToBase64(pair.publicKey) !== input.expectedContainerKeyPublicKey
      ) {
        throw new ContentKeyEnvelopeError(
          `${input.binding.kind} container KEK does not match expected container public key`,
        );
      }
    }
    const publicKeyFingerprint = await toFingerprint(pair.publicKey);
    const aad = mlKemContentKeyWrapAssociatedData(
      input.binding,
      publicKeyFingerprint,
    );
    const { sharedSecret } = pqcClient.mlKem1024Decapsulate({
      ciphertext: decoded.kemCipherText,
      secretKey: pair.secretKey,
    });
    try {
      const wrappingKey = await deriveKemAesWrappingKey(
        sharedSecret,
        aad,
        "decrypt",
      );
      const iv = decoded.kemCipherText.slice(0, AES_GCM_IV_BYTES);
      let plaintext: Uint8Array;
      try {
        plaintext = new Uint8Array(
          await crypto.subtle.decrypt(
            { name: "AES-GCM", iv, additionalData: aad },
            wrappingKey,
            decoded.wrappedKey.slice(),
          ),
        );
      } catch (error) {
        throw new ContentKeyEnvelopeError(
          `${input.binding.kind} content-key unwrap failed authentication`,
          { cause: error },
        );
      }
      if (plaintext.byteLength !== AES_256_KEY_BYTES) {
        throw new ContentKeyEnvelopeError(
          `${input.binding.kind} unwrapped content key has invalid length`,
        );
      }
      return plaintext;
    } finally {
      sharedSecret.fill(0);
    }
  } finally {
    pair.secretKey.fill(0);
  }
}
