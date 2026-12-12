import type { ApiClient } from "@tearleads/api-client";
import type {
  EncapsulationKeyPair,
  SigningKeyPair,
  UserDeviceDescriptor,
  UserDeviceStateCheckpoint,
  UserRootIdentity,
} from "@tearleads/crypto";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import { Unavailable } from "./deviceChainRead";

type DeviceEnrollmentApi = Pick<
  ApiClient,
  | "commitUserDeviceStateResult"
  | "getUserDeviceChainResult"
  | "getUserDeviceKeysResult"
>;

export interface DeviceEnrollmentInput {
  readonly api: DeviceEnrollmentApi;
  readonly execSql: ExecSql;
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly rootIdentity?:
    | {
        readonly rootRecoveryPublicKey: Uint8Array;
        readonly rootSigningPublicKey: Uint8Array;
      }
    | undefined;
  readonly rootSigningKeyPair?: SigningKeyPair | null | undefined;
  readonly rootRecoveryKeyPair?: EncapsulationKeyPair | null | undefined;
  /**
   * What this install is, already prepared, sealed into its entry when the
   * root identity adds it; none leaves the entry without one.
   */
  readonly descriptor?: UserDeviceDescriptor | null | undefined;
  /** False once the sign-in this enrollment belongs to has ended. */
  readonly isCurrent: () => boolean;
  /**
   * The head of the user's chain as the sign-in's response reported it. It
   * stands in for the first read of the head unless it is behind the stored
   * checkpoint; a retry reads the head again.
   */
  readonly signInHead?: UserDeviceStateCheckpoint | undefined;
  /** How long enrollment may hold a sign-in; defaults to 15 seconds. */
  readonly timeoutMs?: number | undefined;
  /** Internal callback receiving the unwrapped epoch secrets once enrolled. */
  readonly onEnrolledKeyEpochSecrets?:
    | ((keyEpochSecrets: readonly Uint8Array[]) => void)
    | undefined;
  /** Internal callback fired when a non-self device removal commits. */
  readonly onOtherDeviceRemovalCommitted?:
    | ((input: {
        readonly keyEpochSecrets: readonly Uint8Array[] | null;
        readonly nextKeyEpoch: number;
      }) => void)
    | undefined;
}

/** The caller's input with the deadline applied to it. */
export interface Deadlined extends DeviceEnrollmentInput {
  readonly request: {
    readonly reportErrors: false;
    readonly signal: AbortSignal;
  };
}

/** The root key pairs, which only an install signing in with them holds. */
export function requireRootKeyPairs(input: Deadlined): {
  readonly rootRecoveryKeyPair: EncapsulationKeyPair;
  readonly rootSigningKeyPair: SigningKeyPair;
} {
  if (!input.rootSigningKeyPair || !input.rootRecoveryKeyPair) {
    throw new Unavailable(
      "root keys are required to enroll an unpaired install",
    );
  }
  return {
    rootRecoveryKeyPair: input.rootRecoveryKeyPair,
    rootSigningKeyPair: input.rootSigningKeyPair,
  };
}

/** The root identity the chain is verified against, from whichever is held. */
export function resolveEnrollmentRootIdentity(
  input: Deadlined,
): UserRootIdentity | null {
  const rootSigningPublicKey =
    input.rootIdentity?.rootSigningPublicKey ??
    input.rootSigningKeyPair?.signingPublicKey;
  const rootRecoveryPublicKey =
    input.rootIdentity?.rootRecoveryPublicKey ??
    input.rootRecoveryKeyPair?.publicKey;
  if (!rootSigningPublicKey || !rootRecoveryPublicKey) return null;
  return {
    rootRecoveryPublicKey,
    rootSigningPublicKey,
    userId: input.userId,
  };
}
