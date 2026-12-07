import { bytesToBase64 } from "@tearleads/encoding";
import { bytesToHex } from "../../primitives/hex";
import { sign } from "../../signing/sign";
import { verify } from "../../signing/verify";
import { encodeArtifactJson } from "../core/artifactJson";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { digestHex, recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { userDeviceStateClient } from "../core/userDeviceStateClient";

const TEXT_ENCODER = new TextEncoder();
const PAIRING_BOUND = recordArtifactBound("device pairing commitment");
/** Longer than a token, which is the longest text pairing accepts. */
const MAX_PAIRING_TEXT_LENGTH = 256;
const REQUEST_BOUND = recordArtifactBound("device pairing request");
const APPROVAL_BOUND = recordArtifactBound("device pairing approval");

export const DEVICE_PAIRING_TOKEN_PREFIX = "tearleads-pair:v1:";
export const DEVICE_PAIRING_NONCE_BYTES = 16;
export const DEVICE_PAIRING_ID_HEX_LENGTH = 32;
export const DEVICE_PAIRING_NONCE_HEX_LENGTH = DEVICE_PAIRING_NONCE_BYTES * 2;
export const DEVICE_PAIRING_COMMITMENT_HEX_LENGTH = 64;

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

/**
 * A string as it crosses into the core. One with a lone surrogate is none of
 * what pairing accepts, and no Protobuf string: it crosses as the empty
 * string, which is none either.
 */
function crossing(text: string): string {
  if (!text.isWellFormed()) return "";
  // The core trims too. Trimming here bounds what crosses: nothing pairing
  // accepts is as long as a token, however much white space is around it.
  const trimmed = text.trim();
  return trimmed.length > MAX_PAIRING_TEXT_LENGTH ? "" : trimmed;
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
  const { obligations, outcome } =
    userDeviceStateClient.verifyDevicePairingRequest({
      // Only what a request is crosses: whatever else its holder keeps
      // beside it stays here.
      request: encodeArtifactJson(
        {
          deviceId: input.deviceId,
          signingPublicKey: input.signingPublicKey,
          encapsulationPublicKey: input.encapsulationPublicKey,
          selfSignature: input.selfSignature,
        },
        REQUEST_BOUND,
      ),
    });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  // The core judged the request's sizes and encodings; its self-signature is
  // the one thing left, and the request holds exactly when that verifies.
  const [selfSignature] = obligations;
  if (!outcome.value) return false;
  if (!selfSignature || obligations.length !== 1) {
    throw new Error("@tearleads/core named no signature for a pairing request");
  }
  return verify(
    selfSignature.signature,
    selfSignature.message,
    selfSignature.publicKey,
  );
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
  const { outcome } = userDeviceStateClient.formatDevicePairingSasCode({
    commitmentHex: crossing(commitmentHex),
  });
  return outcome.case === "value"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/** Formats a pairing token string for QR codes and copy/paste entry. */
export function formatDevicePairingToken(token: DevicePairingToken): string {
  const { outcome } = userDeviceStateClient.formatDevicePairingToken({
    token: {
      pairingId: crossing(token.pairingId),
      pairingNonceHex: crossing(token.pairingNonceHex),
      commitmentHex: crossing(token.commitmentHex),
    },
  });
  return outcome.case === "value"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/** Parses and validates a scanned or pasted device pairing token. */
export function parseDevicePairingToken(
  raw: string,
): DevicePairingToken | null {
  const { token } = userDeviceStateClient.parseDevicePairingToken({
    raw: crossing(raw),
  });
  return token
    ? {
        version: 1,
        pairingId: token.pairingId,
        pairingNonceHex: token.pairingNonceHex,
        commitmentHex: token.commitmentHex,
      }
    : null;
}

/**
 * The approving device's answer as it crosses: what the tag covers, without
 * the nonce, which crosses beside it in a message the core wipes.
 */
function approvalTag(
  input: DevicePairingApprovalPayload & { readonly pairingNonceHex: string },
  approvalTag?: string,
) {
  return userDeviceStateClient.devicePairingApprovalTag({
    approval: encodeArtifactJson(
      {
        pairingId: input.pairingId,
        userId: input.userId,
        rootSigningPublicKey: input.rootSigningPublicKey,
        rootRecoveryPublicKey: input.rootRecoveryPublicKey,
        headStateHash: input.headStateHash,
      },
      APPROVAL_BOUND,
    ),
    pairingNonceHex: crossing(input.pairingNonceHex),
    approvalTag: approvalTag === undefined ? undefined : crossing(approvalTag),
  }).outcome;
}

/**
 * Computes the HMAC-SHA-256 approval tag authenticating the approving device's
 * root identity and committed head hash to the new device using `pairingNonce`.
 */
export function computeDevicePairingApprovalTag(
  input: DevicePairingApprovalPayload & { readonly pairingNonceHex: string },
): string {
  const outcome = approvalTag(input);
  if (outcome.case !== "tag") {
    return throwCoreRefusal(
      outcome.case === "refusal" ? outcome.value : undefined,
    );
  }
  return bytesToHex(outcome.value);
}

/** Verifies the approving device's HMAC-SHA-256 tag in constant time. */
export function verifyDevicePairingApprovalTag(
  input: DevicePairingApprovalPayload & {
    readonly pairingNonceHex: string;
    readonly approvalTag: string;
  },
): boolean {
  const outcome = approvalTag(input, input.approvalTag);
  if (outcome.case !== "verified") {
    return throwCoreRefusal(
      outcome.case === "refusal" ? outcome.value : undefined,
    );
  }
  return outcome.value;
}
