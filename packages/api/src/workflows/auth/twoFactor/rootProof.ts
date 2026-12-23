import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import {
  toFingerprint,
  twoFactorEnableSigningBytes,
  twoFactorSetupSigningBytes,
  verify,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { eq } from "drizzle-orm";
import { sha256Hex } from "../../../utils/sha256";
import { takeSignInChallenge } from "../signInChallenge";
import type { DeviceTrustStore } from "./deviceTrust";

const SETUP_CHALLENGE_DOMAIN = "tearleads.auth.two-factor-setup.v1";

interface UserRootSigningKey {
  readonly fingerprint: string;
  readonly publicKey: Uint8Array;
}

/**
 * Deterministic 64-hex challenge binding a pending two-factor secret to its
 * owner. Because each setup seals a fresh random TOTP secret with a fresh
 * AES-GCM IV, every setup produces a distinct challenge that survives key-value
 * wipes and silent session renewals without extra schema columns.
 */
export function twoFactorSetupChallenge(input: {
  readonly secretCiphertext: string;
  readonly userId: string;
}): string {
  return sha256Hex(
    `${SETUP_CHALLENGE_DOMAIN}:${input.userId}:${input.secretCiphertext}`,
  );
}

async function loadUserRootSigningKey(
  executor: DatabaseSession,
  userId: string,
): Promise<UserRootSigningKey | null> {
  const [user] = await executor
    .select({
      fingerprint: users.fingerprint,
      signingPublicKey: users.signingPublicKey,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;
  const publicKey = base64ToBytes(user.signingPublicKey);
  // Defense in depth: verify the stored root key still matches its fingerprint.
  if ((await toFingerprint(publicKey)) !== user.fingerprint) {
    return null;
  }
  return { fingerprint: user.fingerprint, publicKey };
}

/**
 * Verifies a single-use challenge signature strictly against the user's root
 * signing key (`users.signingPublicKey`), never a paired device key.
 */
export async function verifyTwoFactorSetupRootProof(input: {
  readonly apiOrigin: string;
  readonly challengeStore: Pick<DeviceTrustStore, "getdel">;
  readonly executor: DatabaseSession;
  readonly rootSignature: string;
  readonly userId: string;
}): Promise<boolean> {
  const rootKey = await loadUserRootSigningKey(input.executor, input.userId);
  if (!rootKey) return false;
  const challenge = await takeSignInChallenge(
    input.challengeStore,
    rootKey.fingerprint,
  );
  if (!challenge) return false;
  const payload = twoFactorSetupSigningBytes({
    apiOrigin: input.apiOrigin,
    challengeHex: challenge.challengeHex,
    fingerprint: rootKey.fingerprint,
  });
  return verify(base64ToBytes(input.rootSignature), payload, rootKey.publicKey);
}

export type TwoFactorEnableRootProofOutcome =
  | "invalid_root_signature"
  | "setup_mismatch"
  | "verified";

/**
 * Verifies a confirmation signature strictly against the user's root signing
 * key over `setupChallenge`, then confirms `setupChallenge` still matches the
 * current pending secret. Returning `"setup_mismatch"` only after a valid root
 * signature prevents non-root callers from probing pending setup state while
 * giving root-holding devices an actionable expired-setup refusal (`409`).
 */
export async function verifyTwoFactorEnableRootProof(input: {
  readonly apiOrigin: string;
  readonly executor: DatabaseSession;
  readonly rootSignature: string;
  readonly secretCiphertext: string;
  readonly setupChallenge: string;
  readonly userId: string;
}): Promise<TwoFactorEnableRootProofOutcome> {
  const rootKey = await loadUserRootSigningKey(input.executor, input.userId);
  if (!rootKey) return "invalid_root_signature";
  const payload = twoFactorEnableSigningBytes({
    apiOrigin: input.apiOrigin,
    fingerprint: rootKey.fingerprint,
    setupChallenge: input.setupChallenge,
  });
  if (!verify(base64ToBytes(input.rootSignature), payload, rootKey.publicKey)) {
    return "invalid_root_signature";
  }
  const expectedSetupChallenge = twoFactorSetupChallenge({
    secretCiphertext: input.secretCiphertext,
    userId: input.userId,
  });
  return input.setupChallenge === expectedSetupChallenge
    ? "verified"
    : "setup_mismatch";
}
