import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  computeDevicePairingApprovalTag,
  computeDevicePairingCommitment,
  formatDevicePairingSasCode,
  KeyingVerificationError,
  openDevicePairingDescriptor,
  parseDevicePairingToken,
  recoverUserKeyEpochSecrets,
  type UserDeviceDescriptor,
  userDeviceStateCheckpoint,
  verifyDevicePairingRequest,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  saveUserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "../../data/trustedUserIdentity";
import { normalizeDeviceDescriptor } from "./deviceDescriptorInput";
import {
  type Deadlined,
  type DeviceEnrollmentInput,
  readVerifiedHead,
  Unavailable,
} from "./deviceEnrollment";
import {
  deadlined,
  MAX_ATTEMPTS,
  readOwnChain,
  rootIdentity,
  scopeOf,
  standing,
} from "./deviceManagement";
import {
  resolveChainMutationSigner,
  resolveRecoveryTarget,
} from "./deviceMutationSigner";
import { normalizeDeviceLabel } from "./deviceRename";

export interface DevicePairingApproverInput
  extends Omit<DeviceEnrollmentInput, "api"> {
  readonly api: DeviceEnrollmentInput["api"] &
    Pick<ApiClient, "completeDevicePairingResult" | "getDevicePairingResult">;
}

type DeadlinedApprover = Omit<Deadlined, "api"> & {
  readonly api: DevicePairingApproverInput["api"];
};

export interface DevicePairingCandidate {
  readonly pairingId: string;
  readonly pairingNonceHex: string;
  readonly commitmentHex: string;
  readonly sasCode: string;
  readonly deviceId: string;
  readonly signingPublicKey: string;
  readonly encapsulationPublicKey: string;
  readonly expiresAt: string;
  /**
   * The platform and operating system the new device reported, opened with
   * the scanned nonce, or null when it reported none. A claim to show the user
   * for confirmation, not an attestation.
   */
  readonly reportedDescriptor: UserDeviceDescriptor | null;
}

export interface ApproveDevicePairingOptions {
  readonly label?: string | null | undefined;
  /** The platform and operating system the user confirmed, or null for none. */
  readonly descriptor?: UserDeviceDescriptor | null | undefined;
}

export type InspectDevicePairingOutcome =
  | { readonly status: "ready"; readonly candidate: DevicePairingCandidate }
  | { readonly status: "invalid_token" }
  | { readonly status: "not_found" }
  | { readonly status: "unavailable"; readonly reason: string };

export type ApproveDevicePairingOutcome =
  | { readonly status: "approved"; readonly deviceId: string }
  | {
      readonly status: "committed_not_delivered";
      readonly deviceId: string;
    }
  | { readonly status: "not_found" }
  | { readonly status: "unavailable"; readonly reason: string };

/**
 * Approving device: parses a scanned or pasted token, fetches the rendezvous
 * record, and verifies both the device's ML-DSA-87 self-signature and its
 * out-of-band SHA-256 commitment, then opens the descriptor the device sealed
 * under the token's nonce. A descriptor that does not open is refused: only
 * the server could have put it there.
 */
export async function inspectDevicePairing(
  caller: DevicePairingApproverInput,
  rawToken: string,
): Promise<InspectDevicePairingOutcome> {
  const token = parseDevicePairingToken(rawToken);
  if (!token) return { status: "invalid_token" };

  const input: DeadlinedApprover = {
    ...deadlined(caller),
    api: caller.api,
  };
  const result = await input.api.getDevicePairingResult(
    token.pairingId,
    input.request,
  );
  if (!result.ok) {
    if (result.status === 404) return { status: "not_found" };
    return { status: "unavailable", reason: result.message };
  }

  const record = result.data;
  if (
    record.pairingId !== token.pairingId ||
    !verifyDevicePairingRequest({
      deviceId: record.deviceId,
      encapsulationPublicKey: record.encapsulationPublicKey,
      selfSignature: record.selfSignature,
      signingPublicKey: record.signingPublicKey,
    })
  ) {
    throw new KeyingVerificationError(
      "signature_mismatch",
      "Device pairing request self-signature is invalid",
    );
  }

  const computedCommitment = computeDevicePairingCommitment({
    deviceId: record.deviceId,
    encapsulationPublicKey: record.encapsulationPublicKey,
    pairingId: token.pairingId,
    signingPublicKey: record.signingPublicKey,
  });
  if (computedCommitment !== token.commitmentHex) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Served device pairing keys do not match the scanned commitment",
    );
  }
  const reportedDescriptor =
    record.sealedDescriptor === null
      ? null
      : await openDevicePairingDescriptor({
          deviceId: record.deviceId,
          pairingNonceHex: token.pairingNonceHex,
          sealedDescriptor: record.sealedDescriptor,
        });

  return {
    candidate: {
      commitmentHex: token.commitmentHex,
      deviceId: record.deviceId,
      encapsulationPublicKey: record.encapsulationPublicKey,
      expiresAt: record.expiresAt,
      pairingId: token.pairingId,
      pairingNonceHex: token.pairingNonceHex,
      reportedDescriptor,
      sasCode: formatDevicePairingSasCode(token.commitmentHex),
      signingPublicKey: record.signingPublicKey,
    },
    status: "ready",
  };
}

async function persistApprovedEnrollment(
  input: Deadlined,
  activeOwnDevice: Extract<
    Awaited<ReturnType<typeof readOwnChain>>["stored"],
    { readonly status: "enrolled" }
  > | null,
  committed: ReturnType<typeof userDeviceStateCheckpoint>,
  keyEpochSecrets: readonly Uint8Array[],
): Promise<void> {
  if (!activeOwnDevice) return;
  await saveUserDeviceEnrollment(
    input.execSql,
    scopeOf(input),
    {
      ...activeOwnDevice,
      checkpoint: committed,
      keyEpochSecrets,
    },
    () => {
      if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
    },
  ).catch((error: unknown) => {
    if (
      input.isCurrent() &&
      !(error instanceof UserDeviceEnrollmentConflictError)
    ) {
      throw error;
    }
  });
}

async function attemptApprovePairing(
  input: Deadlined,
  candidate: DevicePairingCandidate,
  device: {
    readonly label: string | null;
    readonly descriptor: UserDeviceDescriptor | null;
  },
): Promise<{ readonly headStateHash: string } | null> {
  const { progress, stored } = await readOwnChain(input);
  if (!progress) {
    throw new Unavailable("this account has no device chain yet");
  }
  // If the exact device (id + both public keys) is already active from an earlier retry, reuse the head hash.
  const alreadyActive = progress.devices.some(
    (device) =>
      device.deviceId === candidate.deviceId &&
      device.signingPublicKey === candidate.signingPublicKey &&
      device.encapsulationPublicKey === candidate.encapsulationPublicKey &&
      device.removedVersion === null,
  );
  if (alreadyActive) {
    const headStateHash = progress.stateHashes.at(-1);
    if (!headStateHash) {
      throw new Unavailable("missing device chain head hash");
    }
    return { headStateHash };
  }

  const activeOwnDevice =
    stored?.status === "enrolled" &&
    standing(progress, stored.deviceId) === "active"
      ? stored
      : null;

  const signer = resolveChainMutationSigner(input, activeOwnDevice, {
    addedDeviceCount: 1,
    lifetimeDeviceCount: progress.devices.length,
    nextKeyEpoch: progress.head.keyEpoch,
    nextVersion: progress.head.version + 1,
  });

  const head = await readVerifiedHead(input, progress);
  if (!head) return null;

  const keyEpochSecrets = await recoverUserKeyEpochSecrets({
    verified: head,
    ...resolveRecoveryTarget(input, activeOwnDevice),
  });

  const authored = await authorUserDeviceState({
    identity: rootIdentity(input),
    progress,
    addDevices: [
      {
        descriptor: device.descriptor,
        deviceId: candidate.deviceId,
        encapsulationPublicKey: base64ToBytes(candidate.encapsulationPublicKey),
        label: device.label,
        signingPublicKey: base64ToBytes(candidate.signingPublicKey),
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets,
    signer,
    signedAt: new Date().toISOString(),
  });
  if (!input.isCurrent()) throw new Unavailable("the sign-in ended");

  const commitResult = await input.api.commitUserDeviceStateResult(
    authored.bundle,
    input.request,
  );
  if (!commitResult.ok) {
    if (commitResult.status === 409) return null;
    throw new Unavailable(commitResult.message);
  }
  const committed = userDeviceStateCheckpoint(authored.progress);
  if (
    commitResult.data.head.userId !== committed.userId ||
    commitResult.data.head.version !== committed.version ||
    commitResult.data.head.stateHash !== committed.stateHash
  ) {
    throw new Unavailable("the server reported a head it was not sent");
  }

  await persistApprovedEnrollment(
    input,
    activeOwnDevice,
    committed,
    keyEpochSecrets,
  );
  return { headStateHash: committed.stateHash };
}

async function ensurePairingRendezvousStillLive(
  input: DeadlinedApprover,
  candidate: DevicePairingCandidate,
): Promise<"live" | "not_found"> {
  const expiresAtMs = Date.parse(candidate.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    return "not_found";
  }
  const live = await input.api.getDevicePairingResult(
    candidate.pairingId,
    input.request,
  );
  if (!live.ok) {
    if (live.status === 404) return "not_found";
    throw new Unavailable(live.message);
  }
  const record = live.data;
  if (
    record.pairingId !== candidate.pairingId ||
    record.deviceId !== candidate.deviceId ||
    record.signingPublicKey !== candidate.signingPublicKey ||
    record.encapsulationPublicKey !== candidate.encapsulationPublicKey ||
    !verifyDevicePairingRequest({
      deviceId: record.deviceId,
      encapsulationPublicKey: record.encapsulationPublicKey,
      selfSignature: record.selfSignature,
      signingPublicKey: record.signingPublicKey,
    }) ||
    computeDevicePairingCommitment({
      deviceId: record.deviceId,
      encapsulationPublicKey: record.encapsulationPublicKey,
      pairingId: record.pairingId,
      signingPublicKey: record.signingPublicKey,
    }) !== candidate.commitmentHex
  ) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Served device pairing record changed before approval",
    );
  }
  return "live";
}

async function completePairingRendezvous(
  input: DeadlinedApprover,
  candidate: DevicePairingCandidate,
  headStateHash: string,
): Promise<ApproveDevicePairingOutcome | null> {
  const identity = rootIdentity(input);
  const rootSigningPublicKey = bytesToBase64(identity.rootSigningPublicKey);
  const rootRecoveryPublicKey = bytesToBase64(identity.rootRecoveryPublicKey);
  const approvalTag = computeDevicePairingApprovalTag({
    headStateHash,
    pairingId: candidate.pairingId,
    pairingNonceHex: candidate.pairingNonceHex,
    rootRecoveryPublicKey,
    rootSigningPublicKey,
    userId: input.userId,
  });

  const completeResult = await input.api.completeDevicePairingResult(
    candidate.pairingId,
    {
      approvalTag,
      headStateHash,
      rootRecoveryPublicKey,
      rootSigningPublicKey,
      userId: input.userId,
    },
    input.request,
  );
  if (!completeResult.ok) {
    if (completeResult.status === 404) {
      return {
        deviceId: candidate.deviceId,
        status: "committed_not_delivered",
      };
    }
    if (completeResult.status === 409) {
      if (completeResult.message.toLowerCase().includes("already completed")) {
        return {
          deviceId: candidate.deviceId,
          status: "committed_not_delivered",
        };
      }
      // Head moved underneath us before complete landed; retry with latest head.
      return null;
    }
    return { status: "unavailable", reason: completeResult.message };
  }
  return { deviceId: candidate.deviceId, status: "approved" };
}

/**
 * Approving device: adds the verified candidate device to the user's device
 * chain and completes the rendezvous with an HMAC-authenticated root payload.
 */
export async function approveDevicePairing(
  caller: DevicePairingApproverInput,
  candidate: DevicePairingCandidate,
  options?: ApproveDevicePairingOptions,
): Promise<ApproveDevicePairingOutcome> {
  const input: DeadlinedApprover = {
    ...deadlined(caller),
    api: caller.api,
  };
  try {
    const device = {
      descriptor: normalizeDeviceDescriptor(options?.descriptor),
      label: normalizeDeviceLabel(options?.label),
    };
    if ((await ensurePairingRendezvousStillLive(input, candidate)) !== "live") {
      return { status: "not_found" };
    }
    for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
      const committed = await attemptApprovePairing(input, candidate, device);
      if (!committed) continue;
      const completed = await completePairingRendezvous(
        input,
        candidate,
        committed.headStateHash,
      );
      if (completed) return completed;
    }
    return { status: "unavailable", reason: "the chain kept changing" };
  } catch (error) {
    if (error instanceof KeyingVerificationError) throw error;
    if (error instanceof Unavailable) {
      return { status: "unavailable", reason: error.message };
    }
    if (!caller.isCurrent()) {
      return { status: "unavailable", reason: "the sign-in ended" };
    }
    throw error;
  }
}
