import {
  bytesToHex,
  CHALLENGE_TTL_SECONDS,
  generateChallenge,
} from "@tearleads/crypto";

interface SignInChallengeStore {
  readonly getdel: (key: string) => Promise<string | null>;
  readonly set: (
    key: string,
    value: string,
    ttlSeconds: number,
  ) => Promise<void>;
}

export interface SignInChallenge {
  readonly challengeHex: string;
  /**
   * The device that a registration enrolled, when its answer brought this
   * challenge. Only the install that registered can hold it then.
   */
  readonly registeredDeviceId: string | null;
}

function challengeKey(fingerprint: string): string {
  return `challenge:${fingerprint}`;
}

/**
 * Issues the challenge that the key `fingerprint` names has to sign, in place
 * of any earlier one. The device is stored in the same value, so it is gone
 * as soon as the challenge is answered, replaced, or expired.
 */
export async function issueSignInChallenge(
  store: Pick<SignInChallengeStore, "set">,
  fingerprint: string,
  registeredDeviceId: string | null = null,
): Promise<string> {
  const challengeHex = bytesToHex(generateChallenge());
  await store.set(
    challengeKey(fingerprint),
    registeredDeviceId === null
      ? challengeHex
      : `${challengeHex}:${registeredDeviceId}`,
    CHALLENGE_TTL_SECONDS,
  );
  return challengeHex;
}

/** Takes the open challenge for one use, or null when there is none. */
export async function takeSignInChallenge(
  store: Pick<SignInChallengeStore, "getdel">,
  fingerprint: string,
): Promise<SignInChallenge | null> {
  const stored = await store.getdel(challengeKey(fingerprint));
  if (!stored) return null;
  const [challengeHex = "", registeredDeviceId = null] = stored.split(":");
  return { challengeHex, registeredDeviceId };
}
