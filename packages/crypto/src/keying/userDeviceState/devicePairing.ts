import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { ML_KEM1024_PUBLIC_KEY_BYTES } from "../../encapsulation/generateKeyPair";
import { hmacSha256Tag } from "../../primitives/hashClient";
import { bytesToHex, hexToBytes } from "../../primitives/hex";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "../../signing/generateKeyPair";
import { sign } from "../../signing/sign";
import { verify } from "../../signing/verify";
import { encodeArtifactJson } from "../core/artifactJson";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { digestHex, recordArtifactBound } from "../core/coreKeying";
import { userDeviceStateClient } from "../core/userDeviceStateClient";

const TEXT_ENCODER = new TextEncoder();
const PAIRING_BOUND = recordArtifactBound("device pairing commitment");

export const DEVICE_PAIRING_TOKEN_PREFIX = "tearleads-pair:v1:";
export const DEVICE_PAIRING_NONCE_BYTES = 16;
export const DEVICE_PAIRING_ID_HEX_LENGTH = 32;
export const DEVICE_PAIRING_NONCE_HEX_LENGTH = DEVICE_PAIRING_NONCE_BYTES * 2;
export const DEVICE_PAIRING_COMMITMENT_HEX_LENGTH = 64;
const DEVICE_PAIRING_SAS_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const LOWER_HEX_32 = /^[0-9a-f]{32}$/;
const LOWER_HEX_64 = /^[0-9a-f]{64}$/;

export interface DevicePairingToken {
  readonly version: 1;
  readonly pairingId: string;
  readonly pairingNonceHex: string;
  readonly commitmentHex: string;
}

export interface DevicePairingRequestInput {
  readonly deviceId: string;
  readonly signingPublicKey: string;
  readonly encapsulationPublicKey: string;
}

export interface DevicePairingApprovalPayload {
  readonly pairingId: string;
  readonly userId: string;
  readonly rootSigningPublicKey: string;
  readonly rootRecoveryPublicKey: string;
  readonly headStateHash: string;
}

function decodeCanonicalBase64(
  value: string,
  expectedLength: number,
): Uint8Array | null {
  try {
    const bytes = base64ToBytes(value);
    if (bytes.byteLength !== expectedLength) return null;
    return bytesToBase64(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

function pairingRequestMessage(input: DevicePairingRequestInput): Uint8Array {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.device-pairing.request",
      payload: {
        version: 1,
        deviceId: input.deviceId,
        signingPublicKey: input.signingPublicKey,
        encapsulationPublicKey: input.encapsulationPublicKey,
      },
    }),
  );
}

function pairingApprovalMessage(
  input: DevicePairingApprovalPayload,
): Uint8Array {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.device-pairing.approval",
      payload: {
        version: 1,
        pairingId: input.pairingId,
        userId: input.userId,
        rootSigningPublicKey: input.rootSigningPublicKey,
        rootRecoveryPublicKey: input.rootRecoveryPublicKey,
        headStateHash: input.headStateHash,
      },
    }),
  );
}

function constantTimeBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

/** Generates a 128-bit random pairing nonce (32 lowercase hex characters). */
export function createDevicePairingNonceHex(): string {
  return bytesToHex(
    crypto.getRandomValues(new Uint8Array(DEVICE_PAIRING_NONCE_BYTES)),
  );
}

/**
 * Self-signs a new device's pairing request with its ML-DSA-87 private key so
 * the rendezvous server and approving device verify proof of possession.
 */
export function signDevicePairingRequest(input: {
  readonly deviceId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
  readonly encapsulationPublicKey: Uint8Array;
}): string {
  const message = pairingRequestMessage({
    deviceId: input.deviceId,
    signingPublicKey: bytesToBase64(input.signingPublicKey),
    encapsulationPublicKey: bytesToBase64(input.encapsulationPublicKey),
  });
  return bytesToBase64(sign(message, input.signingPrivateKey));
}

/** Verifies canonical key sizes and the device's ML-DSA-87 self-signature. */
export function verifyDevicePairingRequest(
  input: DevicePairingRequestInput & { readonly selfSignature: string },
): boolean {
  const signingPublicKey = decodeCanonicalBase64(
    input.signingPublicKey,
    ML_DSA87_PUBLIC_KEY_BYTES,
  );
  const encapsulationPublicKey = decodeCanonicalBase64(
    input.encapsulationPublicKey,
    ML_KEM1024_PUBLIC_KEY_BYTES,
  );
  const signature = decodeCanonicalBase64(
    input.selfSignature,
    ML_DSA87_SIGNATURE_BYTES,
  );
  if (!signingPublicKey || !encapsulationPublicKey || !signature) {
    return false;
  }
  return verify(signature, pairingRequestMessage(input), signingPublicKey);
}

/**
 * Computes the SHA-256 commitment binding a rendezvous `pairingId` to the new
 * device's identity and public keys. Travels out-of-band in the QR / pairing
 * token so the approving device detects any server key substitution.
 */
export function computeDevicePairingCommitment(
  input: DevicePairingRequestInput & { readonly pairingId: string },
): string {
  const { outcome } = userDeviceStateClient.devicePairingCommitment({
    pairing: encodeArtifactJson(
      {
        pairingId: input.pairingId,
        deviceId: input.deviceId,
        signingPublicKey: input.signingPublicKey,
        encapsulationPublicKey: input.encapsulationPublicKey,
      },
      PAIRING_BOUND,
    ),
  });
  return digestHex(outcome);
}

/**
 * Formats an 8-character (40-bit) human-comparable SAS confirmation code
 * (`XXXX-XXXX`) from the pairing commitment hex.
 */
export function formatDevicePairingSasCode(commitmentHex: string): string {
  const normalized = commitmentHex.trim().toLowerCase();
  if (!LOWER_HEX_64.test(normalized)) {
    throw new Error("Device pairing commitment must be 64 hex characters.");
  }
  const bytes = hexToBytes(normalized);
  // Read the leading 40 bits (5 bytes) as eight 5-bit alphabet indices.
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  const b2 = bytes[2] ?? 0;
  const b3 = bytes[3] ?? 0;
  const b4 = bytes[4] ?? 0;
  const indices = [
    b0 >> 3,
    ((b0 & 0x07) << 2) | (b1 >> 6),
    (b1 >> 1) & 0x1f,
    ((b1 & 0x01) << 4) | (b2 >> 4),
    ((b2 & 0x0f) << 1) | (b3 >> 7),
    (b3 >> 2) & 0x1f,
    ((b3 & 0x03) << 3) | (b4 >> 5),
    b4 & 0x1f,
  ];
  const chars = indices.map(
    (index) => DEVICE_PAIRING_SAS_ALPHABET[index] ?? "",
  );
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

/** Formats a pairing token string for QR codes and copy/paste entry. */
export function formatDevicePairingToken(token: DevicePairingToken): string {
  const pairingId = token.pairingId.trim().toLowerCase();
  const pairingNonceHex = token.pairingNonceHex.trim().toLowerCase();
  const commitmentHex = token.commitmentHex.trim().toLowerCase();
  if (
    !LOWER_HEX_32.test(pairingId) ||
    !LOWER_HEX_32.test(pairingNonceHex) ||
    !LOWER_HEX_64.test(commitmentHex)
  ) {
    throw new Error("Invalid device pairing token fields.");
  }
  return `${DEVICE_PAIRING_TOKEN_PREFIX}${pairingId}:${pairingNonceHex}:${commitmentHex}`;
}

/** Parses and validates a scanned or pasted device pairing token. */
export function parseDevicePairingToken(
  raw: string,
): DevicePairingToken | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(DEVICE_PAIRING_TOKEN_PREFIX)) {
    return null;
  }
  const remainder = trimmed.slice(DEVICE_PAIRING_TOKEN_PREFIX.length);
  const parts = remainder.split(":");
  if (parts.length !== 3) {
    return null;
  }
  const pairingId = (parts[0] ?? "").toLowerCase();
  const pairingNonceHex = (parts[1] ?? "").toLowerCase();
  const commitmentHex = (parts[2] ?? "").toLowerCase();
  if (
    !LOWER_HEX_32.test(pairingId) ||
    !LOWER_HEX_32.test(pairingNonceHex) ||
    !LOWER_HEX_64.test(commitmentHex)
  ) {
    return null;
  }
  return {
    version: 1,
    pairingId,
    pairingNonceHex,
    commitmentHex,
  };
}

/**
 * Computes the HMAC-SHA-256 approval tag authenticating the approving device's
 * root identity and committed head hash to the new device using `pairingNonce`.
 */
export function computeDevicePairingApprovalTag(
  input: DevicePairingApprovalPayload & { readonly pairingNonceHex: string },
): string {
  const nonceHex = input.pairingNonceHex.trim().toLowerCase();
  if (!LOWER_HEX_32.test(nonceHex)) {
    throw new Error("Device pairing nonce must be 32 hex characters.");
  }
  return bytesToHex(
    hmacSha256Tag(hexToBytes(nonceHex), pairingApprovalMessage(input)),
  );
}

/** Verifies the approving device's HMAC-SHA-256 tag in constant time. */
export function verifyDevicePairingApprovalTag(
  input: DevicePairingApprovalPayload & {
    readonly pairingNonceHex: string;
    readonly approvalTag: string;
  },
): boolean {
  const nonceHex = input.pairingNonceHex.trim().toLowerCase();
  const providedHex = input.approvalTag.trim().toLowerCase();
  if (!LOWER_HEX_32.test(nonceHex) || !LOWER_HEX_64.test(providedHex)) {
    return false;
  }
  const expected = hmacSha256Tag(
    hexToBytes(nonceHex),
    pairingApprovalMessage(input),
  );
  return constantTimeBytesEqual(expected, hexToBytes(providedHex));
}
