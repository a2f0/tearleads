import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { encodeArtifactJson } from "../core/artifactJson";
import { recordArtifactBound, settleKeyingOutcome } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { runVerifier, throwVerification } from "../core/shared";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import type { KeyingVerificationResult } from "../core/verificationError";
import { extendUserDeviceChainProgress } from "./userDeviceChain";
import { historySignaturePrefix } from "./userDeviceState";
import type {
  SealedUserKeyring,
  SignedUserDeviceState,
  UserDeviceChainProgress,
  UserDeviceStateBundle,
  UserKeyEnvelope,
  UserRootIdentity,
} from "./userDeviceStateTypes";
import {
  headArtifactsFromValue,
  illFormedSignature,
  SEALED_USER_KEYRING_BOUND,
  trustedText,
  trustedUserDeviceChain,
  trustedUserDeviceState,
  USER_DEVICE_STATE_LINK_BOUND,
  USER_KEY_ENVELOPES_BOUND,
  userDeviceStateFromValue,
} from "./userDeviceWire";
import { unwrapUserKeyEpochSecret } from "./userKeyEnvelopes";
import { openUserKeyring } from "./userKeyring";

/*
 * A state with the private-to-the-user artifacts it commits to, read by
 * `@tearleads/core` (`keying/device/bundle.rs`).
 */

const BUNDLE_BOUND = recordArtifactBound("user device state bundle");

export interface VerifiedUserDeviceStateBundle {
  readonly progress: UserDeviceChainProgress;
  readonly keyEnvelopes: UserKeyEnvelope[];
  readonly sealedUserKeyring: SealedUserKeyring | null;
}

export interface NormalizedUserDeviceStateLink {
  readonly state: SignedUserDeviceState;
  readonly addedDeviceKeys: readonly {
    readonly deviceId: string;
    readonly signingPublicKey: unknown;
    readonly encapsulationPublicKey: unknown;
  }[];
  readonly userEncryptionPublicKey: unknown;
}

/**
 * A bundle with `null` for the value of each property it has: all the core
 * needs to judge that a bundle is its three parts and nothing else. A bundle
 * at its limits is longer than one artifact may be, so the parts themselves
 * cross beside it.
 */
function bundleShell(bundle: unknown): unknown {
  if (!isPlainObject(bundle)) return null;
  const shell: object = Object.create(Object.getPrototypeOf(bundle));
  for (const key of Reflect.ownKeys(bundle)) {
    Object.defineProperty(shell, key, {
      value: null,
      enumerable: Object.prototype.propertyIsEnumerable.call(bundle, key),
    });
  }
  return shell;
}

/** A bundle as it crosses: its shape, and each of its parts. */
function bundleParts(bundle: unknown) {
  const held: Record<string, unknown> = isPlainObject(bundle) ? bundle : {};
  const { link, keyEnvelopes, sealedUserKeyring } = held;
  return {
    held: { link },
    crossing: {
      bundle: encodeArtifactJson(bundleShell(bundle), BUNDLE_BOUND),
      link: encodeArtifactJson(link, USER_DEVICE_STATE_LINK_BOUND),
      keyEnvelopes: encodeArtifactJson(keyEnvelopes, USER_KEY_ENVELOPES_BOUND),
      sealedUserKeyring: encodeArtifactJson(
        sealedUserKeyring,
        SEALED_USER_KEYRING_BOUND,
      ),
    },
  };
}

/**
 * Verifies a link as `advanceUserDeviceChain` does, and that the envelopes and
 * keyring beside it are the ones its state signs: the check a server runs
 * before storing a state, and a user's device before unwrapping from one.
 * Whether the envelopes open is known only to their recipients.
 */
export function verifyUserDeviceStateBundle(input: {
  readonly identity: UserRootIdentity;
  readonly progress: UserDeviceChainProgress | null;
  readonly bundle: UserDeviceStateBundle;
}): Promise<KeyingVerificationResult<VerifiedUserDeviceStateBundle>> {
  return runVerifier(async () => {
    const { identity } = input;
    const response = userDeviceStateClient.verifyUserDeviceStateBundle({
      userId: trustedText(identity.userId, "the pinned root identity"),
      rootSigningPublicKey: identity.rootSigningPublicKey,
      rootRecoveryPublicKey: identity.rootRecoveryPublicKey,
      progress: input.progress
        ? trustedUserDeviceChain(input.progress, true)
        : undefined,
      ...bundleParts(input.bundle).crossing,
    });
    const verified = await settleKeyingOutcome(
      response.obligations,
      response.outcome,
      historySignaturePrefix,
    );
    const progress = extendUserDeviceChainProgress(
      input.progress,
      verified?.advance,
    );
    // A bundle has one link, so its advance has a head: an answer without
    // one read no link, and the chain given is not the chain verified.
    if (!verified?.advance?.head || !progress) {
      throw new Error("@tearleads/core accepted a bundle of no state");
    }
    return { progress, ...headArtifactsFromValue(verified.artifacts) };
  });
}

/**
 * Checks the envelopes and keyring served for the head of a chain that is
 * already verified: what a user's own device does after reading its chain link
 * by link, before it unwraps anything from them.
 */
export function verifyUserDeviceHeadArtifacts(input: {
  readonly progress: UserDeviceChainProgress;
  readonly keyEnvelopes: unknown;
  readonly sealedUserKeyring: unknown;
}): Promise<KeyingVerificationResult<VerifiedUserDeviceStateBundle>> {
  return runVerifier(async () => {
    const { outcome } = userDeviceStateClient.verifyUserDeviceHeadArtifacts({
      head: trustedUserDeviceState(input.progress.head),
      keyEnvelopes: encodeArtifactJson(
        input.keyEnvelopes,
        USER_KEY_ENVELOPES_BOUND,
      ),
      sealedUserKeyring: encodeArtifactJson(
        input.sealedUserKeyring,
        SEALED_USER_KEYRING_BOUND,
      ),
    });
    if (outcome.case !== "value") {
      return throwCoreRefusal(outcome.value);
    }
    return {
      progress: input.progress,
      ...headArtifactsFromValue(outcome.value),
    };
  });
}

/**
 * Every key epoch's secret, oldest first, for one of the user's own devices
 * (or, with a null `deviceId`, for the recovery key): the current epoch from
 * the recipient's envelope and the earlier ones from the keyring. Each is
 * proven to be the secret of the epoch the verified chain records, so a
 * keyring another device sealed wrongly is refused here.
 */
export async function recoverUserKeyEpochSecrets(input: {
  readonly verified: VerifiedUserDeviceStateBundle;
  readonly deviceId: string | null;
  readonly secretKey: Uint8Array;
}): Promise<Uint8Array[]> {
  const { keyEnvelopes, progress, sealedUserKeyring } = input.verified;
  const currentSecret = await unwrapUserKeyEpochSecret({
    state: progress.head,
    keyEnvelopes,
    deviceId: input.deviceId,
    secretKey: input.secretKey,
  });
  const predecessors = sealedUserKeyring
    ? await openUserKeyring({ keyring: sealedUserKeyring, currentSecret })
    : [];
  if (
    predecessors.length !== progress.keyEpochs.length - 1 ||
    predecessors.some(
      (entry, index) =>
        entry.userEncryptionKeyFingerprint !==
        progress.keyEpochs[index]?.userEncryptionKeyFingerprint,
    )
  ) {
    throwVerification(
      "hash_mismatch",
      "sealed user keyring does not hold the chain's earlier key epochs",
    );
  }
  return [...predecessors.map((entry) => entry.secret), currentSecret];
}

/**
 * A bundle in canonical form, without verifying it: what two submissions of
 * one bundle have in common however their arrays were ordered. A server uses
 * it to recognize a retried commit as the head it already stored.
 */
export function normalizeUserDeviceStateBundle(value: unknown): {
  readonly link: NormalizedUserDeviceStateLink;
  readonly keyEnvelopes: UserKeyEnvelope[];
  readonly sealedUserKeyring: SealedUserKeyring | null;
} {
  const { held, crossing } = bundleParts(value);
  const { outcome } =
    userDeviceStateClient.normalizeUserDeviceStateBundle(crossing);
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  const normalized = outcome.value;
  const signature =
    normalized.signature ??
    illFormedSignature(crossing.link, ["state", "signature"]);
  // The core judged the link's shape; nothing judges the keys it lists or
  // the user key beside them, so they are the link's own, as they were.
  const link: Record<string, unknown> = isPlainObject(held.link)
    ? held.link
    : {};
  const { addedDeviceKeys: listed, userEncryptionPublicKey } = link;
  const positions = new Set(
    normalized.addedDeviceKeys.map(({ listedAt }) => listedAt),
  );
  if (
    signature === undefined ||
    !Array.isArray(listed) ||
    positions.size !== listed.length ||
    normalized.addedDeviceKeys.length !== listed.length
  ) {
    throw new Error("@tearleads/core answered without a bundle's link");
  }
  return {
    link: {
      state: { ...userDeviceStateFromValue(normalized.state), signature },
      addedDeviceKeys: normalized.addedDeviceKeys.map(
        ({ deviceId, listedAt }) => {
          const keys: unknown = listed[listedAt];
          if (!isPlainObject(keys)) {
            throw new Error("@tearleads/core answered with keys no link lists");
          }
          const { encapsulationPublicKey, signingPublicKey } = keys;
          return { deviceId, encapsulationPublicKey, signingPublicKey };
        },
      ),
      userEncryptionPublicKey,
    },
    ...headArtifactsFromValue(normalized.artifacts),
  };
}
