import {
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  streamDetachedMemberEnvelopes,
  streamPayloadCiphertextHash,
} from "../principalPolicy/principalPolicyArtifactStreamCrossing";
import {
  artifactIfItFits,
  crossEntry,
  HEAD_FIELDS,
  pickMemberEnvelopes,
} from "../principalPolicy/principalPolicyCrossing";
import { pick } from "../principalPolicy/principalPolicyStateCrossing";
import {
  orderedEntry,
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
 * member envelopes, and payloads streamed through `StepPrincipalPolicy` into
 * compact detached summaries.
 */

export interface CurrentToCross {
  readonly current: PrincipalPolicyCurrent;
  /** The state a verified history, or a policy issued from one, holds. */
  readonly expected?: PrincipalPolicySignedState | undefined;
}

const TEXT_ENCODER = new TextEncoder();
const INLINE_ENTRY_BUDGET = 256 * 1024;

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
  return orderedEntry(
    entry,
    outcome.value,
    "@tearleads/core accepted a current state that is none",
  );
}

function tryInlineCurrent(
  rawEntry: {
    readonly state: PrincipalPolicySignedState;
    readonly projection: PrincipalPolicyCurrent["currentProjection"];
    readonly grants: PrincipalPolicyCurrent["currentGrants"];
  },
  current: PrincipalPolicyCurrent,
  crossedExpected: unknown,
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

function verifyStreamedCurrent(
  rawEntry: {
    readonly state: PrincipalPolicySignedState;
    readonly projection: PrincipalPolicyCurrent["currentProjection"];
    readonly grants: PrincipalPolicyCurrent["currentGrants"];
  },
  current: PrincipalPolicyCurrent,
  crossedExpected: unknown,
  text: string | undefined,
): NormalizedPrincipalPolicyStateChainEntry {
  const inlineEntry = crossEntry(rawEntry);
  let entry: StreamedPolicyEntry =
    inlineEntry && artifactIfItFits(inlineEntry.crossed, INLINE_ENTRY_BUDGET)
      ? { ...inlineEntry, detached: false }
      : streamDetachedEntry(rawEntry);

  const detachedPayloadHash =
    text === undefined ? undefined : streamPayloadCiphertextHash(text);
  let memberEnvelopes: unknown = pickMemberEnvelopes(
    current.currentMemberEnvelopes,
  );

  const buildPayload = () => ({
    entry: entry.crossed,
    expected: crossedExpected,
    memberEnvelopes,
    ...(detachedPayloadHash === undefined ? {} : { detachedPayloadHash }),
  });

  const escalations: readonly (() => void)[] = [
    () => {
      memberEnvelopes = streamDetachedMemberEnvelopes(
        current.currentMemberEnvelopes,
      );
    },
    () => {
      if (!entry.detached) {
        entry = streamDetachedEntry(rawEntry);
      }
    },
  ];
  for (const escalate of escalations) {
    if (artifactIfItFits(buildPayload())) break;
    escalate();
  }

  return finishCurrent(entry, encodeArtifactJson(buildPayload(), STEP_BOUND));
}

/**
 * The current entry, normalized, once the core accepts the state and its
 * artifacts. Always verifies in `@tearleads/core`, streaming oversized
 * sub-artifacts through `StepPrincipalPolicy` when needed.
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
  // A payload that holds no text crosses as none, which the core refuses.
  const ciphertext: unknown = current.currentPayload?.ciphertext;
  const text = typeof ciphertext === "string" ? ciphertext : undefined;
  return (
    tryInlineCurrent(rawEntry, current, crossedExpected, text) ??
    verifyStreamedCurrent(rawEntry, current, crossedExpected, text)
  );
}
