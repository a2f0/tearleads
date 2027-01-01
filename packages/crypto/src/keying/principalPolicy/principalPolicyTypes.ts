import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
  PrincipalStateMemberEnvelope,
  SignedPrincipalState,
} from "../../principalState/principalStateTypes";
import type { PrincipalPolicyExternalAuthority } from "./principalPolicyExternalAuthorityTypes";

export type ManagedPrincipalKind = "group" | "organization";

export interface ReferencedPrincipalHead {
  principalType: ManagedPrincipalKind;
  principalId: string;
  version: number;
  keyEpoch: number;
  stateHash: string;
  keyFingerprint: string;
}

export interface PrincipalPolicyCheckpoint {
  readonly principalType: ManagedPrincipalKind;
  readonly principalId: string;
  readonly version: number;
  readonly stateHash: string;
}

export interface PrincipalPolicySignedState extends SignedPrincipalState {
  readonly stateHash: string;
}

export interface PrincipalPolicyStateChainEntry {
  readonly state: PrincipalPolicySignedState;
  readonly projection: readonly PrincipalProjectionMember[];
  readonly grants: readonly PrincipalContainerGrant[];
}

/**
 * Only the ciphertext: it travels beside its state, whose signed
 * `payloadCiphertextHash` commits to it (#2903 P23).
 */
export interface PrincipalPolicyPayload {
  readonly ciphertext: string;
}

export interface PrincipalPolicyMemberEnvelopes {
  readonly principalType: ManagedPrincipalKind;
  readonly principalId: string;
  readonly stateHash: string;
  readonly epoch: number;
  readonly envelopes: readonly PrincipalStateMemberEnvelope[];
}

export interface PrincipalPolicySnapshot {
  readonly currentState: PrincipalPolicySignedState;
  readonly currentProjection: readonly PrincipalProjectionMember[];
  readonly currentGrants: readonly PrincipalContainerGrant[];
  readonly previousStates: readonly PrincipalPolicyStateChainEntry[];
}

/** A snapshot with the current state's payload and member envelopes. */
export interface PrincipalPolicyBundle extends PrincipalPolicySnapshot {
  readonly currentPayload: PrincipalPolicyPayload;
  readonly currentMemberEnvelopes: PrincipalPolicyMemberEnvelopes;
}

export interface PrincipalPolicySignerPublicKey {
  readonly userId: string;
  readonly signingKeyFingerprint: string;
  readonly signingPublicKey: Uint8Array;
}

/** What a policy chain is verified against, besides itself. */
interface PrincipalPolicyEvidence {
  readonly externalAuthority?: PrincipalPolicyExternalAuthority;
  readonly expectedReference?: ReferencedPrincipalHead;
  readonly signerPublicKeys: readonly PrincipalPolicySignerPublicKey[];
}

export interface VerifyPrincipalPolicyBundleInput
  extends PrincipalPolicyEvidence {
  readonly bundle: PrincipalPolicyBundle;
  readonly localCheckpoint?: PrincipalPolicyCheckpoint | null;
}

export interface VerifyPrincipalPolicySnapshotInput
  extends PrincipalPolicyEvidence {
  readonly snapshot: PrincipalPolicySnapshot;
}

export interface NormalizedPrincipalPolicyStateChainEntry {
  readonly state: PrincipalPolicySignedState;
  readonly projection: PrincipalProjectionMember[];
  readonly grants: PrincipalContainerGrant[];
}

const verifiedPrincipalPolicyBrand: unique symbol = Symbol(
  "verifiedPrincipalPolicy",
);
const verifiedPrincipalPolicySnapshotBrand: unique symbol = Symbol();

interface VerifiedPrincipalPolicyFields {
  readonly principalType: ManagedPrincipalKind;
  readonly principalId: string;
  readonly version: number;
  readonly keyEpoch: number;
  readonly stateHash: string;
  readonly state: PrincipalPolicySignedState;
  readonly projection: PrincipalProjectionMember[];
  readonly grants: PrincipalContainerGrant[];
  readonly checkpoint: PrincipalPolicyCheckpoint;
}

export interface VerifiedPrincipalPolicy extends VerifiedPrincipalPolicyFields {
  readonly history?: readonly NormalizedPrincipalPolicyStateChainEntry[];
  readonly [verifiedPrincipalPolicyBrand]: true;
}

export interface VerifiedPrincipalPolicySnapshot
  extends VerifiedPrincipalPolicyFields {
  readonly history: readonly NormalizedPrincipalPolicyStateChainEntry[];
  readonly [verifiedPrincipalPolicySnapshotBrand]: true;
}

export type AnyVerifiedPrincipalPolicy =
  VerifiedPrincipalPolicy | VerifiedPrincipalPolicySnapshot;

/** Current artifacts whose authorization history is delivered separately. */
export type PrincipalPolicyCurrent = Omit<
  PrincipalPolicyBundle,
  "previousStates"
>;

const verifiedCurrentBrand: unique symbol = Symbol(
  "verifiedPrincipalPolicyCurrent",
);

/** Verified current artifacts and selected history, never a full-chain policy. */
export interface VerifiedPrincipalPolicyCurrent
  extends VerifiedPrincipalPolicyFields {
  readonly [verifiedCurrentBrand]: true;
  readonly retainedHistory: NonNullable<VerifiedPrincipalPolicy["history"]>;
}

const verifiedSelectionBrand: unique symbol = Symbol(
  "verifiedPrincipalPolicySelection",
);

/** Public authorization only; neither full history nor current key material. */
export interface VerifiedPrincipalPolicySelection
  extends VerifiedPrincipalPolicyFields,
    Pick<VerifiedPrincipalPolicyCurrent, "retainedHistory"> {
  readonly [verifiedSelectionBrand]: true;
}

/** Exact membership and explicitly retained citations for authorization. */
export type PrincipalPolicyAuthorization =
  | AnyVerifiedPrincipalPolicy
  | VerifiedPrincipalPolicyCurrent
  | VerifiedPrincipalPolicySelection;

export function makeVerifiedPrincipalPolicy(
  value: Omit<VerifiedPrincipalPolicy, typeof verifiedPrincipalPolicyBrand>,
): VerifiedPrincipalPolicy {
  return {
    ...value,
    [verifiedPrincipalPolicyBrand]: true,
  };
}

export function makeVerifiedPrincipalPolicySnapshot(
  value: Omit<
    VerifiedPrincipalPolicySnapshot,
    typeof verifiedPrincipalPolicySnapshotBrand
  >,
): VerifiedPrincipalPolicySnapshot {
  return {
    ...value,
    [verifiedPrincipalPolicySnapshotBrand]: true,
  };
}

export function makeVerifiedPrincipalPolicyCurrent(
  value: Omit<VerifiedPrincipalPolicyCurrent, typeof verifiedCurrentBrand>,
): VerifiedPrincipalPolicyCurrent {
  return { ...value, [verifiedCurrentBrand]: true };
}

export function makeVerifiedPrincipalPolicySelection(
  value: Omit<VerifiedPrincipalPolicySelection, typeof verifiedSelectionBrand>,
): VerifiedPrincipalPolicySelection {
  return { ...value, [verifiedSelectionBrand]: true };
}
