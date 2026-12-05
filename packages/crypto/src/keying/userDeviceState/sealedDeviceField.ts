import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { throwVerification } from "../core/shared";

/**
 * A short device field (a label or a descriptor) sealed with AES-256-GCM as
 * canonical base64 of the 12-byte IV followed by the ciphertext and tag. The
 * server stores it and cannot read it.
 */
const TEXT_ENCODER = new TextEncoder();
const SEALED_OVERHEAD_BYTES = AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES;

/** Associated data binding a sealed field to its purpose and owner. */
export function sealedDeviceFieldAad(
  domain: string,
  payload: KeyingCanonicalJson,
): Uint8Array {
  return TEXT_ENCODER.encode(serializeKeyingCanonicalJson({ domain, payload }));
}

/** Canonical base64 of an IV, 1 to `maxPlaintextBytes` bytes, and a tag. */
export function readSealedDeviceField(
  value: unknown,
  label: string,
  maxPlaintextBytes: number,
): { readonly base64: string; readonly bytes: Uint8Array } {
  const maxSealedBytes = SEALED_OVERHEAD_BYTES + maxPlaintextBytes;
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(maxSealedBytes / 3) * 4
  ) {
    throwVerification("invalid_shape", `${label} must be a bounded string`);
  }
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(value);
  } catch {
    throwVerification("invalid_shape", `${label} must be base64`);
  }
  if (
    bytesToBase64(bytes) !== value ||
    bytes.byteLength <= SEALED_OVERHEAD_BYTES ||
    bytes.byteLength > maxSealedBytes
  ) {
    throwVerification(
      "invalid_shape",
      `${label} must be a canonical sealed value`,
    );
  }
  return { base64: value, bytes };
}

export async function sealDeviceField(input: {
  readonly key: Uint8Array;
  readonly additionalData: Uint8Array;
  readonly plaintext: Uint8Array;
}): Promise<string> {
  const encrypted = await encryptWithDek(
    input.plaintext,
    input.key,
    input.additionalData,
  );
  const sealed = new Uint8Array(AES_GCM_IV_BYTES + encrypted.ciphertext.length);
  sealed.set(encrypted.iv);
  sealed.set(encrypted.ciphertext, AES_GCM_IV_BYTES);
  return bytesToBase64(sealed);
}

/** Strict UTF-8 text, or null for bytes that are not well formed. */
export function decodeUtf8OrNull(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The plaintext, or null when the key or associated data does not open it. */
export async function openDeviceField(input: {
  readonly key: Uint8Array;
  readonly additionalData: Uint8Array;
  readonly sealed: Uint8Array;
}): Promise<Uint8Array | null> {
  try {
    return await decryptWithDek(
      {
        iv: input.sealed.slice(0, AES_GCM_IV_BYTES),
        ciphertext: input.sealed.slice(AES_GCM_IV_BYTES),
      },
      input.key,
      input.additionalData,
    );
  } catch {
    return null;
  }
}
