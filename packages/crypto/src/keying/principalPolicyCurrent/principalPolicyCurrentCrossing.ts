import { ordered } from "../../principalState/principalCollectionKeying";
import type { PrincipalStateExternalAuthority } from "../../principalState/principalState";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  crossEntry,
  HEAD_FIELDS,
  pickAuthority,
  pickMemberEnvelopes,
} from "../principalPolicy/principalPolicyCrossing";
import type { PrincipalPolicyExternalAuthority } from "../principalPolicy/principalPolicyExternalAuthorityTypes";
import { pick } from "../principalPolicy/principalPolicyStateCrossing";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyCurrent,
  PrincipalPolicySignedState,
} from "../principalPolicy/principalPolicyTypes";

/*
 * How a policy's current state and the artifacts beside it cross into
 * `@tearleads/core` (`verify_policy_current` there): in one request, with
 * what a local verifier holds the state to. Member envelopes have no limit,
 * so artifacts that do not fit a request do not cross, and their caller
 * verifies them as principalPolicyCurrentOversized.ts says.
 */

/** The next signer of a group's policy. */
export interface CurrentMutationToCross {
  readonly signerUserId: string;
  readonly externalAuthority: PrincipalPolicyExternalAuthority | undefined;
  readonly latestAuthority: PrincipalStateExternalAuthority | null;
}

export interface CurrentToCross {
  readonly current: PrincipalPolicyCurrent;
  /** The state a verified history, or a policy issued from one, holds. */
  readonly expected?: PrincipalPolicySignedState | undefined;
  readonly mutation?: CurrentMutationToCross | undefined;
}

const TEXT_ENCODER = new TextEncoder();

/** A mutation as it crosses, or null if its signer is no text to cross. */
function crossMutation(mutation: CurrentMutationToCross | undefined) {
  if (!mutation) return { crossed: undefined };
  const { signerUserId } = mutation;
  if (typeof signerUserId !== "string" || !signerUserId.isWellFormed()) {
    return null;
  }
  return {
    crossed: {
      signerUserId,
      externalAuthority: pickAuthority(mutation.externalAuthority),
      latestAuthority: pick(mutation.latestAuthority, HEAD_FIELDS),
    },
  };
}

/**
 * The current entry, normalized, once the core accepts the state and its
 * artifacts; or null if they cannot cross. Throws the core's refusal.
 */
export function verifyCurrentInCore(
  input: CurrentToCross,
): NormalizedPrincipalPolicyStateChainEntry | null {
  const { current, expected } = input;
  const entry = crossEntry({
    state: current.currentState,
    projection: current.currentProjection,
    grants: current.currentGrants,
  });
  const mutation = crossMutation(input.mutation);
  if (!entry || !mutation) return null;
  // A payload that holds no text crosses as none, which the core refuses.
  const ciphertext: unknown = current.currentPayload?.ciphertext;
  const text = typeof ciphertext === "string" ? ciphertext : undefined;
  if (text !== undefined && text.length > MAX_KEYING_ARTIFACT_JSON_LENGTH) {
    return null;
  }
  const payloadCiphertext =
    text === undefined ? undefined : TEXT_ENCODER.encode(text);
  const room =
    MAX_KEYING_ARTIFACT_JSON_LENGTH - (payloadCiphertext?.byteLength ?? 0);
  if (!(room > 0)) return null;
  const artifact = artifactIfItFits(
    {
      entry: entry.crossed,
      expected: expected && {
        head: pick(expected, HEAD_FIELDS),
        signature: expected.signature,
      },
      mutation: mutation.crossed,
      memberEnvelopes: pickMemberEnvelopes(current.currentMemberEnvelopes),
    },
    room,
  );
  if (!artifact) return null;
  const { outcome } = principalKeyingClient.verifyPrincipalPolicyCurrent({
    current: artifact,
    payloadCiphertext,
  });
  if (outcome.case !== "order") {
    return throwCoreRefusal(outcome.value);
  }
  if (!entry.state) {
    throw new Error("@tearleads/core accepted a current state that is none");
  }
  return {
    state: entry.state,
    projection: ordered(entry.projection, outcome.value.projection),
    grants: ordered(entry.grants, outcome.value.grants),
  };
}
