import {
  assertExactKeys,
  runVerifier,
  throwVerification,
} from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  advanceUserDeviceChain,
  type NormalizedUserDeviceStateLink,
  normalizeUserDeviceStateLink,
} from "./userDeviceChain";
import type {
  SealedUserKeyring,
  UserDeviceChainProgress,
  UserDeviceStateBundle,
  UserKeyEnvelope,
  UserRootIdentity,
} from "./userDeviceStateTypes";
import {
  assertUserKeyEnvelopesMatchState,
  normalizeUserKeyEnvelopes,
  unwrapUserKeyEpochSecret,
} from "./userKeyEnvelopes";
import {
  assertSealedUserKeyringMatchesState,
  normalizeSealedUserKeyring,
  openUserKeyring,
} from "./userKeyring";

export interface VerifiedUserDeviceStateBundle {
  readonly progress: UserDeviceChainProgress;
  readonly keyEnvelopes: UserKeyEnvelope[];
  readonly sealedUserKeyring: SealedUserKeyring | null;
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
    const bundle = assertExactKeys(
      input.bundle,
      ["keyEnvelopes", "link", "sealedUserKeyring"],
      "user device state bundle",
    );
    const advanced = await advanceUserDeviceChain({
      identity: input.identity,
      progress: input.progress,
      link: input.bundle.link,
    });
    if (!advanced.ok) throw advanced.error;
    const progress = advanced.value;
    return {
      progress,
      keyEnvelopes: await assertUserKeyEnvelopesMatchState(
        progress.head,
        bundle.keyEnvelopes,
      ),
      sealedUserKeyring: await assertSealedUserKeyringMatchesState(
        progress.head,
        bundle.sealedUserKeyring,
      ),
    };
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
  return runVerifier(async () => ({
    progress: input.progress,
    keyEnvelopes: await assertUserKeyEnvelopesMatchState(
      input.progress.head,
      input.keyEnvelopes,
    ),
    sealedUserKeyring: await assertSealedUserKeyringMatchesState(
      input.progress.head,
      input.sealedUserKeyring,
    ),
  }));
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
  const bundle = assertExactKeys(
    value,
    ["keyEnvelopes", "link", "sealedUserKeyring"],
    "user device state bundle",
  );
  return {
    link: normalizeUserDeviceStateLink(bundle.link),
    keyEnvelopes: normalizeUserKeyEnvelopes(bundle.keyEnvelopes),
    sealedUserKeyring:
      bundle.sealedUserKeyring === null
        ? null
        : normalizeSealedUserKeyring(bundle.sealedUserKeyring),
  };
}
