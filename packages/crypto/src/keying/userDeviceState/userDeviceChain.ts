import type { SignatureObligation } from "@tearleads/core";
import { base64ToBytes } from "@tearleads/encoding";
import {
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_DEVICES,
} from "@tearleads/validators/util";
import { bytesToHex } from "../../primitives/hex";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import {
  MAX_SIGNATURE_BATCH_ITEMS,
  type SignatureVerificationInput,
} from "../../signing/verifyBatch";
import {
  type ArtifactJson,
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
  MAX_KEYING_ARTIFACT_NOTES,
} from "../core/artifactJson";
import {
  type KeyingOutcome,
  type SignatureDischarge,
  settleKeyingOutcome,
} from "../core/coreKeying";
import {
  assertExactKeys,
  normalizeSortedUniqueArray,
  readHashString,
  readPositiveInteger,
  runVerifier,
  throwVerification,
  toVerificationResult,
} from "../core/shared";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  historySignaturePrefix,
  normalizeSignedUserDeviceState,
} from "./userDeviceState";
import { readUuid } from "./userDeviceStateFields";
import type {
  SignedUserDeviceState,
  UserDeviceChainDevice,
  UserDeviceChainProgress,
  UserDeviceStateCheckpoint,
  UserDeviceStateLink,
  UserRootIdentity,
} from "./userDeviceStateTypes";
import {
  trustedText,
  trustedUserDeviceChain,
  USER_DEVICE_STATE_LINK_BOUND,
  type UserDeviceChainAdvance,
  userDeviceStateFromValue,
} from "./userDeviceWire";

export interface NormalizedUserDeviceStateLink {
  readonly state: SignedUserDeviceState;
  readonly addedDeviceKeys: readonly {
    readonly deviceId: string;
    readonly signingPublicKey: unknown;
    readonly encapsulationPublicKey: unknown;
  }[];
  readonly userEncryptionPublicKey: unknown;
}

/** A link in canonical form: exact keys, a normalized state, keys by device. */
export function normalizeUserDeviceStateLink(
  value: unknown,
): NormalizedUserDeviceStateLink {
  const record = assertExactKeys(
    value,
    ["addedDeviceKeys", "state", "userEncryptionPublicKey"],
    "user device state link",
  );
  if (
    !Array.isArray(record.addedDeviceKeys) ||
    record.addedDeviceKeys.length > MAX_USER_DEVICES
  ) {
    throwVerification(
      "invalid_shape",
      `user device state link.addedDeviceKeys must be an array of at most ${MAX_USER_DEVICES} devices`,
    );
  }
  return {
    state: normalizeSignedUserDeviceState(record.state),
    addedDeviceKeys: normalizeSortedUniqueArray(
      record.addedDeviceKeys,
      (entry) => {
        const label = "user device state link.addedDeviceKeys[]";
        const keys = assertExactKeys(
          entry,
          ["deviceId", "encapsulationPublicKey", "signingPublicKey"],
          label,
        );
        return { ...keys, deviceId: readUuid(keys, "deviceId", label) };
      },
      (entry) => entry.deviceId,
      "user device state link.addedDeviceKeys",
    ),
    userEncryptionPublicKey: record.userEncryptionPublicKey,
  };
}

/** Checks a chain's signatures together, remembering each it accepts. */
function historySignatureBatchPrefix(
  signatures: readonly SignatureVerificationInput[],
): number {
  return verifyHistorySignature.acceptedPrefixLength(signatures);
}

interface ChainRun {
  readonly identity: UserRootIdentity;
  readonly progress: UserDeviceChainProgress | null;
  readonly links: Iterable<unknown>;
  /** The links are a chain's, read with `verifyUserDeviceChain`'s rules. */
  readonly wholeChain: boolean;
  readonly discharge: SignatureDischarge;
}

/**
 * The links of one request, as they cross, and why reading stopped: the
 * request is full and more links may follow, the links are exhausted, or
 * the next link cannot cross and is refused with `error`.
 */
type LinkWindow = { readonly links: ArtifactJson[] } & (
  | { readonly status: "more"; readonly next: ArtifactJson | null }
  | { readonly status: "exhausted" }
  | { readonly status: "refused"; readonly error: unknown }
);

/**
 * What a link costs a request: its text, and what its notes carry, in UTF-16
 * code units, as `encodeArtifactJson` counts one artifact.
 */
function linkLength(link: ArtifactJson): number {
  return link.notes.reduce(
    (length, note) =>
      note.path.reduce((sum, segment) => sum + segment.length, length) +
      (note.utf16?.byteLength ?? 0) / 2,
    link.json.length,
  );
}

/**
 * Reads the links of one request: no more than `room` signatures may still be
 * held, and together the links are no more than one artifact may be, in text
 * and in notes. A link is read only when the request has room for it, as the
 * verifier reads a link only once the signatures held before it have settled.
 */
function readLinkWindow(
  links: Iterator<unknown>,
  held: ArtifactJson | null,
  room: number,
): LinkWindow {
  const window: ArtifactJson[] = [];
  let length = 0;
  let notes = 0;
  let pending = held;
  for (;;) {
    if (window.length >= room) {
      return { status: "more", links: window, next: pending };
    }
    if (!pending) {
      const read = links.next();
      if (read.done) return { status: "exhausted", links: window };
      try {
        pending = encodeArtifactJson(read.value, USER_DEVICE_STATE_LINK_BOUND);
      } catch (error) {
        return { status: "refused", links: window, error };
      }
    }
    length += linkLength(pending);
    notes += pending.notes.length;
    const full =
      length > MAX_KEYING_ARTIFACT_JSON_LENGTH ||
      notes > MAX_KEYING_ARTIFACT_NOTES;
    if (window.length > 0 && full) {
      return { status: "more", links: window, next: pending };
    }
    window.push(pending);
    pending = null;
  }
}

function hashes(stateHashes: Uint8Array): string[] {
  const hex = bytesToHex(stateHashes);
  return Array.from({ length: hex.length / 64 }, (_, index) =>
    hex.slice(index * 64, (index + 1) * 64),
  );
}

/** `progress` extended by what the links of one request added to it. */
function extendProgress(
  progress: UserDeviceChainProgress | null,
  advance: UserDeviceChainAdvance,
): UserDeviceChainProgress | null {
  // No link was read: the chain is the one given.
  if (!advance.head) return progress;
  const head = userDeviceStateFromValue(advance.head);
  const removed = new Map(
    advance.removedDeviceIndexes.map((position, index) => [
      position,
      advance.removedDeviceVersions[index],
    ]),
  );
  return {
    userId: head.userId,
    rootSigningKeyFingerprint: head.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: head.rootRecoveryKeyFingerprint,
    head,
    stateHashes: [
      ...(progress?.stateHashes ?? []),
      ...hashes(advance.stateHashes),
    ],
    devices: [
      ...(progress?.devices ?? []).map((device, index) => {
        const removedVersion = removed.get(index);
        return removedVersion === undefined
          ? device
          : { ...device, removedVersion };
      }),
      ...advance.addedDevices.map((device) => ({
        deviceId: device.deviceId,
        signingPublicKey: device.signingPublicKey,
        signingKeyFingerprint: device.signingKeyFingerprint,
        encapsulationPublicKey: device.encapsulationPublicKey,
        encapsulationKeyFingerprint: device.encapsulationKeyFingerprint,
        addedAt: device.addedAt,
        addedVersion: device.addedVersion,
        removedVersion: device.removedVersion ?? null,
      })),
    ],
    keyEpochs: [
      ...(progress?.keyEpochs ?? []),
      ...advance.openedKeyEpochs.map((epoch) => ({
        keyEpoch: epoch.keyEpoch,
        userEncryptionPublicKey: epoch.userEncryptionPublicKey,
        userEncryptionKeyFingerprint: epoch.userEncryptionKeyFingerprint,
        openedVersion: epoch.openedVersion,
      })),
    ],
  };
}

const NOTHING_ASKED: KeyingOutcome<null> = { case: "value", value: null };

/**
 * Asks the core to read one request's links against `progress`, and answers
 * the signatures it named, its outcome, and the chain those links leave.
 *
 * With no link to read there is nothing to ask but a chain's own rules, once:
 * that saved progress is the pinned identity's, and that there is a genesis.
 * A link that could not cross is refused ahead of the second.
 */
function readLinks(
  run: ChainRun,
  progress: UserDeviceChainProgress | null,
  window: LinkWindow,
  first: boolean,
): {
  readonly obligations: readonly SignatureObligation[];
  readonly outcome: KeyingOutcome<unknown>;
  readonly progress: UserDeviceChainProgress | null;
} {
  const chainRules =
    first &&
    run.wholeChain &&
    (window.status !== "refused" || progress !== null);
  if (window.links.length === 0 && !chainRules) {
    return { obligations: [], outcome: NOTHING_ASKED, progress };
  }
  const { obligations, outcome } = userDeviceStateClient.verifyUserDeviceChain({
    userId: trustedText(run.identity.userId, "the pinned root identity"),
    rootSigningPublicKey: run.identity.rootSigningPublicKey,
    rootRecoveryPublicKey: run.identity.rootRecoveryPublicKey,
    progress: progress ? trustedUserDeviceChain(progress, true) : undefined,
    links: window.links,
    wholeChain: first && run.wholeChain,
  });
  return {
    obligations,
    outcome,
    progress:
      outcome.case === "value"
        ? extendProgress(progress, outcome.value)
        : progress,
  };
}

/**
 * Reads links against a chain in `@tearleads/core` (`keying/device/chain.rs`)
 * and checks the signatures it names here.
 *
 * The core reads a link against links whose signatures are still held, at
 * most `MAX_SIGNATURE_BATCH_ITEMS` of them, and nothing leaves before they
 * settle, progress or refusal: if a held signature is refused, that is the
 * outcome, as it is one link at a time, and whatever was read past it is
 * discarded.
 */
async function runChain(run: ChainRun): Promise<UserDeviceChainProgress> {
  const links = run.links[Symbol.iterator]();
  let progress = run.progress;
  let held: SignatureObligation[] = [];
  let next: ArtifactJson | null = null;
  for (let first = true; ; first = false) {
    const window = readLinkWindow(
      links,
      next,
      MAX_SIGNATURE_BATCH_ITEMS - held.length,
    );
    const read = readLinks(run, progress, window, first);
    next = window.status === "more" ? window.next : null;
    progress = read.progress;
    held = [...held, ...read.obligations];
    const settles =
      read.outcome.case !== "value" ||
      window.status !== "more" ||
      held.length >= MAX_SIGNATURE_BATCH_ITEMS;
    if (settles) {
      await settleKeyingOutcome(held, read.outcome, run.discharge);
      held = [];
    }
    if (window.status === "refused") throw window.error;
    if (window.status === "exhausted") break;
  }
  if (!progress) {
    throw new Error("@tearleads/core accepted a user device chain of no state");
  }
  return progress;
}

/**
 * Verifies one link against the pinned root identity and the chain verified so
 * far (`null` to verify genesis), and returns the chain extended by it.
 */
export function advanceUserDeviceChain(input: {
  readonly identity: UserRootIdentity;
  readonly progress: UserDeviceChainProgress | null;
  readonly link: UserDeviceStateLink;
}): Promise<KeyingVerificationResult<UserDeviceChainProgress>> {
  return runVerifier(() =>
    runChain({
      identity: input.identity,
      progress: input.progress,
      links: [input.link],
      wholeChain: false,
      discharge: historySignaturePrefix,
    }),
  );
}

/** Verifies `links` in order, starting from genesis or from `progress`. */
export function verifyUserDeviceChain(input: {
  readonly identity: UserRootIdentity;
  readonly progress?: UserDeviceChainProgress | null;
  readonly links: readonly UserDeviceStateLink[];
}): Promise<KeyingVerificationResult<UserDeviceChainProgress>> {
  return runVerifier(() =>
    runChain({
      identity: input.identity,
      progress: input.progress ?? null,
      links: input.links,
      wholeChain: true,
      discharge: historySignatureBatchPrefix,
    }),
  );
}

export function userDeviceStateCheckpoint(
  progress: UserDeviceChainProgress,
): UserDeviceStateCheckpoint {
  return {
    userId: progress.userId,
    version: progress.head.version,
    stateHash: progress.stateHashes.at(-1) ?? "",
  };
}

/**
 * A verified chain must contain the state this device last accepted for the
 * user: an older head is a rollback, and a different state at the remembered
 * version is a fork.
 */
export function assertUserDeviceChainExtendsCheckpoint(
  progress: UserDeviceChainProgress,
  checkpoint: UserDeviceStateCheckpoint | null,
): void {
  if (!checkpoint) return;
  const label = "user device state checkpoint";
  const record = assertExactKeys(
    checkpoint,
    ["stateHash", "userId", "version"],
    label,
  );
  const userId = readUuid(record, "userId", label);
  const version = readPositiveInteger(record, "version", label);
  if (version > MAX_USER_DEVICE_STATE_VERSION) {
    throwVerification("invalid_shape", `${label}.version is out of range`);
  }
  const stateHash = readHashString(record, "stateHash", label);
  if (userId !== progress.userId) {
    throwVerification(
      "object_mismatch",
      "user device state checkpoint belongs to another user",
    );
  }
  if (version > progress.head.version) {
    throwVerification(
      "rollback",
      "user device chain is older than the local checkpoint",
    );
  }
  if (progress.stateHashes[version - 1] !== stateHash) {
    throwVerification(
      "equivocation",
      "user device chain conflicts with the local checkpoint",
    );
  }
}

/**
 * Resolves the key behind a signature that cites `stateHash`: the device must
 * have been active in that state of the verified chain. A device removed later
 * still resolves for the states it was active in, so history it signed stays
 * verifiable; refusing what it signs after removal is the acceptor's job.
 */
export function resolveUserDeviceSigner(input: {
  readonly progress: UserDeviceChainProgress;
  readonly stateHash: string;
  readonly deviceId: string;
  readonly signingKeyFingerprint: string;
}): KeyingVerificationResult<{
  readonly device: UserDeviceChainDevice;
  readonly signingPublicKey: Uint8Array;
  readonly version: number;
}> {
  const { progress } = input;
  const version = progress.stateHashes.indexOf(input.stateHash) + 1;
  try {
    if (version === 0) {
      throwVerification(
        "missing_dependency",
        "cited user device state is not in the verified chain",
      );
    }
    const device = progress.devices.find(
      (candidate) => candidate.deviceId === input.deviceId,
    );
    if (
      !device ||
      device.signingKeyFingerprint !== input.signingKeyFingerprint
    ) {
      throwVerification(
        "signer_mismatch",
        "signer is not a device key of this user",
      );
    }
    if (
      device.addedVersion > version ||
      (device.removedVersion !== null && device.removedVersion <= version)
    ) {
      throwVerification(
        "unauthorized",
        "signing device was not active in the cited user device state",
      );
    }
    return {
      ok: true,
      value: {
        device,
        signingPublicKey: base64ToBytes(device.signingPublicKey),
        version,
      },
    };
  } catch (error) {
    return toVerificationResult(error);
  }
}

/** The user encryption key of `keyEpoch`, or of the head when omitted. */
export function resolveUserEncryptionKey(
  progress: UserDeviceChainProgress,
  keyEpoch = progress.head.keyEpoch,
): {
  readonly keyEpoch: number;
  readonly userEncryptionKeyFingerprint: string;
  readonly userEncryptionPublicKey: Uint8Array;
} | null {
  const epoch = progress.keyEpochs[keyEpoch - 1];
  return epoch
    ? {
        keyEpoch: epoch.keyEpoch,
        userEncryptionKeyFingerprint: epoch.userEncryptionKeyFingerprint,
        userEncryptionPublicKey: base64ToBytes(epoch.userEncryptionPublicKey),
      }
    : null;
}
