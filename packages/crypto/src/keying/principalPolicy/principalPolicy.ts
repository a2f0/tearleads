import { ordered } from "../../principalState/principalCollectionKeying";
import { settleKeyingOutcome } from "../core/coreKeying";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  type CrossedPolicyChain,
  crossPolicyChain,
} from "./principalPolicyCrossing";
import { verifyPrincipalPolicyMemberEnvelopes } from "./principalPolicyMemberEnvelopes";
import { verifyOversizedPrincipalPolicyChain } from "./principalPolicyOversized";
import { verifyPrincipalPolicyPayload } from "./principalPolicyPayload";
import { dischargePrincipalPolicySignatures } from "./principalPolicySignatures";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  VerifiedPrincipalPolicy,
  VerifiedPrincipalPolicySnapshot,
  VerifyPrincipalPolicyBundleInput,
  VerifyPrincipalPolicySnapshotInput,
} from "./principalPolicyTypes";
import {
  makeVerifiedPrincipalPolicy,
  makeVerifiedPrincipalPolicySnapshot,
} from "./principalPolicyTypes";

export { verifyPrincipalPolicyCheckpoint } from "./principalPolicyCheckpoint";

/*
 * `@tearleads/core` verifies a principal's policy chain (`keying/principal/
 * policy` there): every entry, every link between two, the expected
 * reference, the local checkpoint, and a bundle's current artifacts, in one
 * crossing. It names the signature of each state, and those are checked
 * here, through the cache they have always been checked through.
 */

/** What the core answers for a chain it accepts. */
type VerifiedChain = Extract<
  ReturnType<
    typeof principalKeyingClient.verifyPrincipalPolicyChain
  >["outcome"],
  { case: "value" }
>["value"];

function areTheSameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}

/**
 * The chain's normalized entries, once the core has accepted the chain and
 * the signature of each of its states holds.
 */
async function settlePolicyChain(
  crossed: CrossedPolicyChain,
): Promise<NormalizedPrincipalPolicyStateChainEntry[]> {
  const chain = crossed.entries;
  const response = principalKeyingClient.verifyPrincipalPolicyChain({
    policy: crossed.policy,
    signerPublicKeys: crossed.signerPublicKeys,
    currentArtifacts: crossed.currentArtifacts,
    payloadCiphertext: crossed.payloadCiphertext,
  });
  // An accepted chain stands on one signature for each of its states, each
  // under a key its caller gave: an answer that names any other is a fault.
  // An obligation with no signature is a state the discharge refuses.
  const { obligations } = response;
  const everyStateIsSigned =
    obligations.length === chain.length &&
    obligations.every(({ publicKey }) =>
      crossed.signerPublicKeys.some((key) => areTheSameBytes(key, publicKey)),
    );
  if (
    response.outcome.case === "value" &&
    !obligations.some(({ signature }) => signature.byteLength === 0) &&
    !everyStateIsSigned
  ) {
    throw new Error(
      "@tearleads/core accepted a principal policy chain without its signatures",
    );
  }
  const verified = await settleKeyingOutcome<VerifiedChain>(
    response.obligations,
    response.outcome,
    dischargePrincipalPolicySignatures,
  );
  if (verified.entries.length !== chain.length) {
    throw new Error(
      "@tearleads/core answered for a principal policy chain it was not given",
    );
  }
  return chain.map((given, index) => {
    const order = verified.entries[index];
    if (!order || !given.state) {
      throw new Error("@tearleads/core lost a principal policy chain entry");
    }
    return {
      state: given.state,
      projection: ordered(given.projection, order.projection),
      grants: ordered(given.grants, order.grants),
    };
  });
}

function verifiedFields(
  history: NormalizedPrincipalPolicyStateChainEntry[],
): Omit<VerifiedPrincipalPolicySnapshot, symbol> {
  const current = history.at(-1);
  if (!current) {
    throw new Error(
      "a verified principal policy chain holds its current state",
    );
  }
  const { state } = current;
  return {
    principalType: state.principalType,
    principalId: state.principalId,
    version: state.version,
    keyEpoch: state.keyEpoch,
    stateHash: state.stateHash,
    state,
    projection: current.projection,
    grants: current.grants,
    history,
    checkpoint: {
      principalType: state.principalType,
      principalId: state.principalId,
      version: state.version,
      stateHash: state.stateHash,
    },
  };
}

export async function verifyPrincipalPolicyBundle({
  bundle,
  externalAuthority,
  expectedReference,
  localCheckpoint,
  signerPublicKeys,
}: VerifyPrincipalPolicyBundleInput): Promise<
  KeyingVerificationResult<VerifiedPrincipalPolicy>
> {
  return runVerifier(async () => {
    const crossed = crossPolicyChain({
      previousStates: bundle.previousStates,
      currentState: bundle.currentState,
      currentProjection: bundle.currentProjection,
      currentGrants: bundle.currentGrants,
      signerPublicKeys,
      externalAuthority,
      expectedReference,
      localCheckpoint,
      currentArtifacts: {
        ciphertext: bundle.currentPayload?.ciphertext,
        memberEnvelopes: bundle.currentMemberEnvelopes,
      },
    });
    if (!crossed) {
      const { normalizedChain } = await verifyOversizedPrincipalPolicyChain({
        bundle,
        externalAuthority,
        expectedReference,
        localCheckpoint,
        signerPublicKeys,
      });
      await verifyPrincipalPolicyPayload({ bundle });
      await verifyPrincipalPolicyMemberEnvelopes({ bundle });
      return makeVerifiedPrincipalPolicy(verifiedFields(normalizedChain));
    }
    return makeVerifiedPrincipalPolicy(
      verifiedFields(await settlePolicyChain(crossed)),
    );
  });
}

export async function verifyPrincipalPolicySnapshot({
  snapshot,
  externalAuthority,
  expectedReference,
  signerPublicKeys,
}: VerifyPrincipalPolicySnapshotInput): Promise<
  KeyingVerificationResult<VerifiedPrincipalPolicySnapshot>
> {
  return runVerifier(async () => {
    const crossed = crossPolicyChain({
      previousStates: snapshot.previousStates,
      currentState: snapshot.currentState,
      currentProjection: snapshot.currentProjection,
      currentGrants: snapshot.currentGrants,
      signerPublicKeys,
      externalAuthority,
      expectedReference,
      localCheckpoint: null,
    });
    if (!crossed) {
      const { normalizedChain } = await verifyOversizedPrincipalPolicyChain({
        bundle: snapshot,
        externalAuthority,
        expectedReference,
        localCheckpoint: null,
        signerPublicKeys,
      });
      return makeVerifiedPrincipalPolicySnapshot(
        verifiedFields(normalizedChain),
      );
    }
    return makeVerifiedPrincipalPolicySnapshot(
      verifiedFields(await settlePolicyChain(crossed)),
    );
  });
}
