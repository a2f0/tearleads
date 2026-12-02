import { assertExactKeys, runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { advanceUserDeviceChain } from "./userDeviceChain";
import type {
  SealedUserKeyring,
  UserDeviceChainProgress,
  UserDeviceStateBundle,
  UserKeyEnvelope,
  UserRootIdentity,
} from "./userDeviceStateTypes";
import { assertUserKeyEnvelopesMatchState } from "./userKeyEnvelopes";
import { assertSealedUserKeyringMatchesState } from "./userKeyring";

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
