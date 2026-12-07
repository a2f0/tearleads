import { bytesToBase64 } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { sign } from "../../signing/sign";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import type { SignatureVerificationInput } from "../../signing/verifyBatch";
import { encodeArtifactJson } from "../core/artifactJson";
import { digestHex, settleKeyingOutcome } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import type {
  SignedUserDeviceState,
  UnsignedUserDeviceState,
} from "./userDeviceStateTypes";
import {
  USER_DEVICE_STATE_BOUND,
  userDeviceStateFromValue,
} from "./userDeviceWire";

/*
 * A user's signed device state, read by `@tearleads/core`
 * (`keying/device/state.rs`): its canonical form, its hash, and the bytes its
 * signature covers. Signing stays here, with the private key.
 */

/** A state in canonical form, with what the core derives from it. */
function normalized(value: unknown, signed: boolean) {
  const { outcome } = userDeviceStateClient.normalizeUserDeviceState({
    state: encodeArtifactJson(value, USER_DEVICE_STATE_BOUND),
    signed,
  });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  return {
    state: userDeviceStateFromValue(outcome.value.state),
    signature: outcome.value.signature,
    stateHash: outcome.value.stateHash,
    signingBytes: outcome.value.signingBytes,
  };
}

export function normalizeUnsignedUserDeviceState(
  value: unknown,
): UnsignedUserDeviceState {
  return normalized(value, false).state;
}

export function toUnsignedUserDeviceState(
  state: UnsignedUserDeviceState,
): UnsignedUserDeviceState {
  return {
    suite: state.suite,
    userId: state.userId,
    version: state.version,
    prevStateHash: state.prevStateHash,
    keyEpoch: state.keyEpoch,
    rootSigningKeyFingerprint: state.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: state.rootRecoveryKeyFingerprint,
    userEncryptionKeyFingerprint: state.userEncryptionKeyFingerprint,
    devices: state.devices,
    keyEnvelopesHash: state.keyEnvelopesHash,
    sealedUserKeyringHash: state.sealedUserKeyringHash,
    signedAt: state.signedAt,
    signerKind: state.signerKind,
    signerDeviceId: state.signerDeviceId,
    signerKeyFingerprint: state.signerKeyFingerprint,
  };
}

export function normalizeSignedUserDeviceState(
  value: unknown,
): SignedUserDeviceState {
  const { state, signature } = normalized(value, true);
  // The core accepted a signature it could not answer with: any string that
  // is not empty is one, and a string with a lone surrogate is no Protobuf
  // string. It is the one this state holds.
  const { signature: held = signature } =
    signature === undefined && isPlainObject(value) ? value : {};
  if (typeof held !== "string") {
    throw new Error("@tearleads/core answered without a state's signature");
  }
  return { ...state, signature: held };
}

/**
 * The hash a successor's `prevStateHash` and every citation name. It covers the
 * signed fields and not the signature, so a state has one hash however many
 * times it is signed.
 */
export async function computeUserDeviceStateHash(
  state: UnsignedUserDeviceState,
): Promise<string> {
  const { stateHash } = normalized(toUnsignedUserDeviceState(state), false);
  return digestHex({ case: "digest", value: stateHash });
}

export async function signUserDeviceState(
  state: UnsignedUserDeviceState,
  signingPrivateKey: Uint8Array,
): Promise<SignedUserDeviceState> {
  const { state: unsigned, signingBytes } = normalized(state, false);
  return {
    ...unsigned,
    signature: bytesToBase64(sign(signingBytes, signingPrivateKey)),
  };
}

/** Checks each signature alone, as a verifier of one state does. */
export function historySignaturePrefix(
  signatures: readonly SignatureVerificationInput[],
): number {
  const refused = signatures.findIndex(
    ({ signature, message, publicKey }) =>
      !verifyHistorySignature(signature, message, publicKey),
  );
  return refused < 0 ? signatures.length : refused;
}

/**
 * Checks one state's signature against the key its signer fields name. Whether
 * that key may sign is the chain's question, not this function's.
 */
export async function assertUserDeviceStateSignature(
  state: SignedUserDeviceState,
  signerPublicKey: Uint8Array,
): Promise<void> {
  const response = userDeviceStateClient.checkUserDeviceStateSignature({
    state: encodeArtifactJson(state, USER_DEVICE_STATE_BOUND),
    signerPublicKey,
  });
  await settleKeyingOutcome(
    response.obligations,
    response.outcome,
    historySignaturePrefix,
  );
}
