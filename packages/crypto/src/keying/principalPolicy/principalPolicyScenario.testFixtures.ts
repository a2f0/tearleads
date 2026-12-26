import type { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
  PrincipalStateExternalAuthority,
  PrincipalStateMember,
} from "../../principalState/principalState";
import type {
  PrincipalPolicySignedState,
  PrincipalPolicyStateChainEntry,
  VerifiedPrincipalPolicy,
} from "../index";
import { verifyPrincipalPolicyBundle } from "../index";
import {
  createBundle,
  type createPolicySigner,
  signPolicyState,
} from "./principalPolicyTestFixtures";

type PolicySigner = Awaited<ReturnType<typeof createPolicySigner>>;
type SignedPolicyFixture = Awaited<ReturnType<typeof signPolicyState>>;

export function policyReferenceOf(state: PrincipalPolicySignedState) {
  return {
    principalType: "group" as const,
    principalId: state.principalId,
    version: state.version,
    keyEpoch: state.keyEpoch,
    stateHash: state.stateHash,
    keyFingerprint: state.keyFingerprint,
  };
}

export function policyCheckpointOf(state: PrincipalPolicySignedState) {
  return {
    principalType: "group" as const,
    principalId: state.principalId,
    version: state.version,
    stateHash: state.stateHash,
  };
}

export function externalAuthorityFromVerified(
  verified: VerifiedPrincipalPolicy,
  currentState: PrincipalPolicySignedState,
) {
  return {
    currentHead: policyReferenceOf(currentState),
    states: (verified.history ?? []).map((entry) => ({
      head: policyReferenceOf(entry.state),
      projection: entry.projection,
    })),
  };
}

export function signInitialPolicyState(input: {
  readonly principalId: string;
  readonly signer: PolicySigner;
  readonly principalKeyPair?: ReturnType<typeof generateKemSeedAndKeyPair>;
  readonly members?: readonly PrincipalStateMember[];
  readonly projection?: readonly PrincipalProjectionMember[];
  readonly grants?: readonly PrincipalContainerGrant[];
  readonly externalAuthority?: PrincipalStateExternalAuthority | null;
  readonly signedAt?: string;
}) {
  return signPolicyState({
    principalId: input.principalId,
    version: 1,
    prevStateHash: null,
    members:
      input.members ??
      (input.projection
        ? input.projection.map(({ userId }) => ({ userId }))
        : [{ userId: input.signer.userId }]),
    signer: input.signer,
    ...(input.principalKeyPair !== undefined
      ? { principalKeyPair: input.principalKeyPair }
      : {}),
    ...(input.projection !== undefined ? { projection: input.projection } : {}),
    ...(input.grants !== undefined ? { grants: input.grants } : {}),
    ...(input.externalAuthority !== undefined
      ? { externalAuthority: input.externalAuthority }
      : {}),
    ...(input.signedAt !== undefined ? { signedAt: input.signedAt } : {}),
  });
}

export function signNextPolicyState(input: {
  readonly previous: SignedPolicyFixture;
  readonly signer: PolicySigner;
  readonly principalKeyPair?: ReturnType<typeof generateKemSeedAndKeyPair>;
  readonly keyEpoch?: number;
  readonly members?: readonly PrincipalStateMember[];
  readonly projection?: readonly PrincipalProjectionMember[];
  readonly grants?: readonly PrincipalContainerGrant[];
  readonly externalAuthority?: PrincipalStateExternalAuthority | null;
}) {
  return signPolicyState({
    principalId: input.previous.state.principalId,
    version: input.previous.state.version + 1,
    prevStateHash: input.previous.state.stateHash,
    members:
      input.members ??
      (input.projection ?? input.previous.entry.projection).map(
        ({ userId }) => ({ userId }),
      ),
    signer: input.signer,
    ...(input.principalKeyPair !== undefined
      ? { principalKeyPair: input.principalKeyPair }
      : {}),
    ...(input.keyEpoch !== undefined ? { keyEpoch: input.keyEpoch } : {}),
    ...(input.projection !== undefined ? { projection: input.projection } : {}),
    ...(input.grants !== undefined ? { grants: input.grants } : {}),
    ...(input.externalAuthority !== undefined
      ? { externalAuthority: input.externalAuthority }
      : {}),
  });
}

export function verifySignedPolicyChain(input: {
  readonly current: SignedPolicyFixture;
  readonly previous?: readonly PrincipalPolicyStateChainEntry[];
  readonly signerPublicKeys: readonly PolicySigner[];
  readonly expectedReference?: ReturnType<typeof policyReferenceOf>;
  readonly localCheckpoint?: ReturnType<typeof policyCheckpointOf>;
  readonly externalAuthority?: Parameters<
    typeof verifyPrincipalPolicyBundle
  >[0]["externalAuthority"];
}) {
  const bundle = createBundle({
    current: input.current,
    ...(input.previous !== undefined ? { previous: input.previous } : {}),
  });
  return verifyPrincipalPolicyBundle({
    bundle,
    signerPublicKeys: [...input.signerPublicKeys],
    ...(input.expectedReference !== undefined
      ? { expectedReference: input.expectedReference }
      : {}),
    ...(input.localCheckpoint !== undefined
      ? { localCheckpoint: input.localCheckpoint }
      : {}),
    ...(input.externalAuthority !== undefined
      ? { externalAuthority: input.externalAuthority }
      : {}),
  });
}
