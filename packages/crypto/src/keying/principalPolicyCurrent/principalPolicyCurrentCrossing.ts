import { ordered } from "../../principalState/principalCollectionKeying";
import type { PrincipalStateExternalAuthority } from "../../principalState/principalState";
import {
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { MAX_INLINE_JSON_LENGTH } from "../core/canonicalPieces";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  compactExternalAuthorityInCore,
  streamDetachedMemberEnvelopes,
  streamPayloadCiphertextHash,
} from "../principalPolicy/principalPolicyArtifactStreamCrossing";
import {
  artifactIfItFits,
  crossEntry,
  HEAD_FIELDS,
  pickAuthority,
  pickMemberEnvelopes,
} from "../principalPolicy/principalPolicyCrossing";
import type { PrincipalPolicyExternalAuthority } from "../principalPolicy/principalPolicyExternalAuthorityTypes";
import { pick } from "../principalPolicy/principalPolicyStateCrossing";
import {
  STEP_BOUND,
  type StreamedPolicyEntry,
  streamDetachedEntry,
} from "../principalPolicy/principalPolicyStreamCrossing";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyCurrent,
  PrincipalPolicySignedState,
} from "../principalPolicy/principalPolicyTypes";

/*
 * How a policy's current state and the artifacts beside it cross into
 * `@tearleads/core` (`verify_policy_current` there): inline in one request
 * when everything fits within 512 KiB, or with oversized projections, grants,
 * member envelopes, payloads, and external authorities streamed through
 * `StepPrincipalPolicy` and `HashService` into compact detached summaries.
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
const INLINE_ENTRY_BUDGET = 256 * 1024;
const INLINE_SUBPART_BUDGET = 128 * 1024;

function crossSignerUserId(signerUserId: unknown): string | null {
  return typeof signerUserId === "string" &&
    signerUserId.isWellFormed() &&
    signerUserId.length <= MAX_INLINE_JSON_LENGTH
    ? signerUserId
    : null;
}

function crossMutation(mutation: CurrentMutationToCross | undefined) {
  if (!mutation) return undefined;
  return {
    signerUserId: crossSignerUserId(mutation.signerUserId),
    externalAuthority: pickAuthority(mutation.externalAuthority),
    latestAuthority: pick(mutation.latestAuthority, HEAD_FIELDS),
  };
}

function finishCurrent(
  entry: Pick<
    StreamedPolicyEntry,
    "state" | "projection" | "grants" | "detached"
  >,
  artifact: ReturnType<typeof encodeArtifactJson>,
  payloadCiphertext?: Uint8Array,
): NormalizedPrincipalPolicyStateChainEntry {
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
    projection: entry.detached
      ? [...entry.projection]
      : ordered(entry.projection, outcome.value.projection),
    grants: entry.detached
      ? [...entry.grants]
      : ordered(entry.grants, outcome.value.grants),
  };
}

function tryInlineCurrent(
  rawEntry: {
    readonly state: PrincipalPolicySignedState;
    readonly projection: PrincipalPolicyCurrent["currentProjection"];
    readonly grants: PrincipalPolicyCurrent["currentGrants"];
  },
  current: PrincipalPolicyCurrent,
  crossedExpected: unknown,
  inlineMutation: ReturnType<typeof crossMutation>,
  text: string | undefined,
): NormalizedPrincipalPolicyStateChainEntry | null {
  const inlineEntry = crossEntry(rawEntry);
  if (
    !inlineEntry ||
    (text !== undefined && text.length > MAX_KEYING_ARTIFACT_JSON_LENGTH)
  ) {
    return null;
  }
  const payloadCiphertext =
    text === undefined ? undefined : TEXT_ENCODER.encode(text);
  const room =
    MAX_KEYING_ARTIFACT_JSON_LENGTH - (payloadCiphertext?.byteLength ?? 0);
  if (!(room > 0)) return null;
  const artifact = artifactIfItFits(
    {
      entry: inlineEntry.crossed,
      expected: crossedExpected,
      mutation: inlineMutation,
      memberEnvelopes: pickMemberEnvelopes(current.currentMemberEnvelopes),
    },
    room,
  );
  if (!artifact) return null;
  return finishCurrent(
    { ...inlineEntry, detached: false },
    artifact,
    payloadCiphertext,
  );
}

function compactMutation(
  mutation: CurrentMutationToCross,
  queryAdminUserIds: readonly unknown[],
) {
  return {
    signerUserId: crossSignerUserId(mutation.signerUserId),
    externalAuthority: compactExternalAuthorityInCore(
      mutation.externalAuthority,
      queryAdminUserIds,
    ),
    latestAuthority: pick(mutation.latestAuthority, HEAD_FIELDS),
  };
}

function verifyStreamedCurrent(
  rawEntry: {
    readonly state: PrincipalPolicySignedState;
    readonly projection: PrincipalPolicyCurrent["currentProjection"];
    readonly grants: PrincipalPolicyCurrent["currentGrants"];
  },
  input: CurrentToCross,
  crossedExpected: unknown,
  inlineMutation: ReturnType<typeof crossMutation>,
  text: string | undefined,
): NormalizedPrincipalPolicyStateChainEntry {
  const { current } = input;
  const queryAdminUserIds = input.mutation ? [input.mutation.signerUserId] : [];
  const inlineEntry = crossEntry(rawEntry);
  let entry: StreamedPolicyEntry =
    inlineEntry && artifactIfItFits(inlineEntry.crossed, INLINE_ENTRY_BUDGET)
      ? { ...inlineEntry, detached: false }
      : streamDetachedEntry(rawEntry, { queryAdminUserIds });

  const payloadCiphertextHash =
    text === undefined ? undefined : streamPayloadCiphertextHash(text);

  const pickedEnvelopes = pickMemberEnvelopes(current.currentMemberEnvelopes);
  let envelopesDetached = !artifactIfItFits(
    pickedEnvelopes,
    INLINE_SUBPART_BUDGET,
  );
  let memberEnvelopes = envelopesDetached
    ? streamDetachedMemberEnvelopes(current.currentMemberEnvelopes)
    : pickedEnvelopes;

  const needsCompactAuthority =
    input.mutation !== undefined &&
    !artifactIfItFits(inlineMutation?.externalAuthority, INLINE_SUBPART_BUDGET);
  let mutation =
    needsCompactAuthority && input.mutation
      ? compactMutation(input.mutation, queryAdminUserIds)
      : inlineMutation;

  const buildPayload = () => ({
    entry: entry.crossed,
    expected: crossedExpected,
    mutation,
    memberEnvelopes,
    ...(payloadCiphertextHash === undefined ? {} : { payloadCiphertextHash }),
  });

  if (!artifactIfItFits(buildPayload()) && !entry.detached) {
    entry = streamDetachedEntry(rawEntry, { queryAdminUserIds });
  }
  if (!artifactIfItFits(buildPayload()) && !envelopesDetached) {
    envelopesDetached = true;
    memberEnvelopes = streamDetachedMemberEnvelopes(
      current.currentMemberEnvelopes,
    );
  }
  if (
    !artifactIfItFits(buildPayload()) &&
    input.mutation &&
    !needsCompactAuthority
  ) {
    mutation = compactMutation(input.mutation, queryAdminUserIds);
  }

  return finishCurrent(entry, encodeArtifactJson(buildPayload(), STEP_BOUND));
}

/**
 * The current entry, normalized, once the core accepts the state and its
 * artifacts. Always verifies in `@tearleads/core`, streaming oversized
 * sub-artifacts through `StepPrincipalPolicy` / `HashService` when needed.
 */
export function verifyCurrentInCore(
  input: CurrentToCross,
): NormalizedPrincipalPolicyStateChainEntry {
  const { current, expected } = input;
  const rawEntry = {
    state: current.currentState,
    projection: current.currentProjection,
    grants: current.currentGrants,
  };
  const crossedExpected = expected && {
    head: pick(expected, HEAD_FIELDS),
    signature: expected.signature,
  };
  const inlineMutation = crossMutation(input.mutation);
  // A payload that holds no text crosses as none, which the core refuses.
  const ciphertext: unknown = current.currentPayload?.ciphertext;
  const text = typeof ciphertext === "string" ? ciphertext : undefined;
  return (
    tryInlineCurrent(
      rawEntry,
      current,
      crossedExpected,
      inlineMutation,
      text,
    ) ??
    verifyStreamedCurrent(
      rawEntry,
      input,
      crossedExpected,
      inlineMutation,
      text,
    )
  );
}
