import type { PrincipalStateExternalAuthority } from "../../principalState/principalState";
import { type ArtifactJson, encodeArtifactJson } from "../core/artifactJson";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  compactExternalAuthorityInCore,
  streamDetachedGrantsDiff,
  streamDetachedProjectionDiff,
  streamDetachedSignerKeys,
} from "../principalPolicy/principalPolicyArtifactStreamCrossing";
import {
  artifactIfItFits,
  type CrossedPolicyEntry,
  HEAD_FIELDS,
  pickAuthority,
} from "../principalPolicy/principalPolicyCrossing";
import type { PrincipalPolicyExternalAuthority } from "../principalPolicy/principalPolicyExternalAuthorityTypes";
import {
  isObject,
  pick,
} from "../principalPolicy/principalPolicyStateCrossing";
import {
  STEP_BOUND,
  type StreamedPolicyEntry,
  streamDetachedEntry,
} from "../principalPolicy/principalPolicyStreamCrossing";
import type {
  PrincipalPolicySignerPublicKey,
  PrincipalPolicyStateChainEntry,
} from "../principalPolicy/principalPolicyTypes";
import type { PageWalkState } from "./principalPolicyHistoryPageWalkMachine";

const INLINE_PREVIOUS_BUDGET = 64 * 1024;
const INLINE_AUTHORITY_BUDGET = 64 * 1024;
const DETACHED_KEY_THRESHOLD = 256 * 1024;

/** Previous entry carried between runs: absent, inline-capable, or detached-only. */
export type WalkPrevious =
  | { readonly status: "none" }
  | {
      readonly status: "inline";
      readonly raw: PrincipalPolicyStateChainEntry;
      readonly crossed: CrossedPolicyEntry;
    }
  | {
      readonly status: "detached_only";
      readonly raw: PrincipalPolicyStateChainEntry;
    };

/** Cached compacted external authority across detached runs of one page. */
export type CachedAuthority =
  | { readonly status: "pending" }
  | { readonly status: "ready"; readonly value: unknown };

export interface DetachedPageEvidence {
  readonly principalType: unknown;
  readonly principalId: unknown;
  readonly signers: unknown;
  readonly references: unknown;
  readonly checkpoint: unknown;
  readonly rawSignerPublicKeys: readonly PrincipalPolicySignerPublicKey[];
  readonly rawExternalAuthority: PrincipalPolicyExternalAuthority | undefined;
  readonly allQuerySigners: readonly unknown[];
  readonly inlinePublicKeys: Uint8Array[];
  readonly inlineKeyBytes: number;
  readonly forceDetachedKeys: boolean;
}

function signerOf(entry: PrincipalPolicyStateChainEntry | undefined): unknown {
  return isObject(entry) && isObject(entry.state)
    ? entry.state.signerUserId
    : undefined;
}

function sameRoot(left: unknown, right: unknown): boolean {
  return typeof left === "string" && left.length > 0 && left === right;
}

function isKeyEpochAdvance(previous: unknown, current: unknown): boolean {
  return (
    typeof previous === "number" &&
    typeof current === "number" &&
    Number.isFinite(previous) &&
    Number.isFinite(current) &&
    current > previous
  );
}

/** Collects signer userIds across every entry of a page for authority compaction. */
export function collectPageSigners(
  entries: readonly PrincipalPolicyStateChainEntry[],
): unknown[] {
  const signers: unknown[] = [];
  for (const entry of entries) {
    const uid = signerOf(entry);
    if (uid !== undefined) signers.push(uid);
  }
  return signers;
}

function resolveAuthority(
  evidence: DetachedPageEvidence,
  cache: CachedAuthority,
): { readonly authority: unknown; readonly nextCache: CachedAuthority } {
  if (cache.status === "ready") {
    return { authority: cache.value, nextCache: cache };
  }
  const picked = pickAuthority(evidence.rawExternalAuthority);
  const value = artifactIfItFits(picked, INLINE_AUTHORITY_BUDGET)
    ? picked
    : compactExternalAuthorityInCore(
        evidence.rawExternalAuthority,
        evidence.allQuerySigners,
      );
  return { authority: value, nextCache: { status: "ready", value } };
}

function crossPreviousForDetached(
  previous: WalkPrevious,
  rawEntry: PrincipalPolicyStateChainEntry | undefined,
): unknown {
  if (previous.status === "none") return null;
  if (
    previous.status === "inline" &&
    artifactIfItFits(previous.crossed.crossed, INLINE_PREVIOUS_BUDGET)
  ) {
    return previous.crossed.crossed;
  }
  return streamDetachedEntry(previous.raw, {
    queryUserIds: [signerOf(rawEntry)],
  }).crossed;
}

function streamEntryDiffs(
  previous: WalkPrevious,
  rawEntry: PrincipalPolicyStateChainEntry | undefined,
): {
  readonly detachedProjectionDiff: string | undefined;
  readonly detachedGrantsDiff: string | undefined;
} {
  if (
    previous.status === "none" ||
    !isObject(previous.raw) ||
    !isObject(rawEntry)
  ) {
    return { detachedProjectionDiff: undefined, detachedGrantsDiff: undefined };
  }
  const prevState = isObject(previous.raw.state)
    ? previous.raw.state
    : undefined;
  const currState = isObject(rawEntry.state) ? rawEntry.state : undefined;
  const detachedProjectionDiff = sameRoot(
    prevState?.projectionRoot,
    currState?.projectionRoot,
  )
    ? undefined
    : streamDetachedProjectionDiff(
        previous.raw.projection,
        rawEntry.projection,
      );
  const detachedGrantsDiff =
    sameRoot(prevState?.grantRoot, currState?.grantRoot) ||
    isKeyEpochAdvance(prevState?.keyEpoch, currState?.keyEpoch)
      ? undefined
      : streamDetachedGrantsDiff(previous.raw.grants, rawEntry.grants);
  return { detachedProjectionDiff, detachedGrantsDiff };
}

function detachedRunEntry(
  rawEntry: PrincipalPolicyStateChainEntry | undefined,
  diffs: {
    readonly detachedProjectionDiff: string | undefined;
    readonly detachedGrantsDiff: string | undefined;
  },
): StreamedPolicyEntry {
  if (rawEntry === undefined) {
    return {
      crossed: null,
      state: undefined,
      projection: [],
      grants: [],
      detached: false,
    };
  }
  return streamDetachedEntry(rawEntry, {
    queryUserIds: [signerOf(rawEntry)],
    ...diffs,
  });
}

/**
 * Prepares one bounded 1-entry detached run for `VerifyPrincipalPolicyHistoryPage`,
 * streaming oversized previous/current projections, grants, transition diffs,
 * external authority, and signer keys through `StepPrincipalPolicy`.
 */
export function prepareDetachedPageRun(input: {
  readonly evidence: DetachedPageEvidence;
  readonly previous: WalkPrevious;
  readonly rawEntry: PrincipalPolicyStateChainEntry | undefined;
  readonly latestAuthority: PrincipalStateExternalAuthority | null;
  readonly walkState: PageWalkState;
  readonly cachedAuthority: CachedAuthority;
}): {
  readonly artifact: ArtifactJson;
  readonly given: StreamedPolicyEntry;
  readonly protoKeys: Uint8Array[];
  readonly nextCachedAuthority: CachedAuthority;
} {
  const { evidence } = input;
  const useDetachedKeys =
    evidence.forceDetachedKeys ||
    evidence.inlineKeyBytes > DETACHED_KEY_THRESHOLD;
  // Detached signer-key handles are single-use to prevent cross-request replay,
  // so oversized key sets re-stream per detached entry run.
  const detachedSignerKeys = useDetachedKeys
    ? streamDetachedSignerKeys(evidence.rawSignerPublicKeys)
    : undefined;
  const protoKeys = useDetachedKeys ? [] : evidence.inlinePublicKeys;
  const { authority, nextCache } = resolveAuthority(
    evidence,
    input.cachedAuthority,
  );
  const crossedPrevious = crossPreviousForDetached(
    input.previous,
    input.rawEntry,
  );
  const diffs = streamEntryDiffs(input.previous, input.rawEntry);
  const given = detachedRunEntry(input.rawEntry, diffs);
  const payload = {
    principalType: evidence.principalType,
    principalId: evidence.principalId,
    signers: evidence.signers,
    ...(detachedSignerKeys === undefined ? {} : { detachedSignerKeys }),
    externalAuthority: authority,
    references: evidence.references,
    checkpoint: evidence.checkpoint,
    previous: crossedPrevious,
    latestAuthority: pick(input.latestAuthority, HEAD_FIELDS),
    entries: [given.crossed],
    ...(input.walkState.status === "accepting" && input.walkState.index
      ? { indexFrontier: input.walkState.index.frontier }
      : {}),
  };
  return {
    artifact: encodeArtifactJson(payload, STEP_BOUND),
    given,
    protoKeys,
    nextCachedAuthority: nextCache,
  };
}

/**
 * Sends non-array `entries` into `VerifyPrincipalPolicyHistoryPage` (inline if
 * it fits `inlineArtifact`, otherwise with detached signer keys and compacted
 * authority) so core refuses it in exact order.
 */
export function refuseNonArrayPageEntries(input: {
  readonly evidence: DetachedPageEvidence;
  readonly inlineArtifact: ArtifactJson | null;
  readonly latestAuthority: PrincipalStateExternalAuthority | null;
  readonly entries: unknown;
}): never {
  if (input.inlineArtifact) {
    const { outcome } = principalKeyingClient.verifyPrincipalPolicyHistoryPage({
      page: input.inlineArtifact,
      signerPublicKeys: input.evidence.inlinePublicKeys,
      more: false,
    });
    if (outcome.case === "refusal") return throwCoreRefusal(outcome.value);
    throw new Error(
      "@tearleads/core walked a history page whose entries are no array",
    );
  }
  const { evidence } = input;
  const detachedSignerKeys = streamDetachedSignerKeys(
    evidence.rawSignerPublicKeys,
  );
  const authority = compactExternalAuthorityInCore(
    evidence.rawExternalAuthority,
    [],
  );
  const artifact = encodeArtifactJson(
    {
      principalType: evidence.principalType,
      principalId: evidence.principalId,
      signers: evidence.signers,
      detachedSignerKeys,
      externalAuthority: authority,
      references: evidence.references,
      checkpoint: evidence.checkpoint,
      previous: null,
      latestAuthority: pick(input.latestAuthority, HEAD_FIELDS),
      entries: input.entries,
    },
    STEP_BOUND,
  );
  const { outcome } = principalKeyingClient.verifyPrincipalPolicyHistoryPage({
    page: artifact,
    signerPublicKeys: [],
    more: false,
  });
  if (outcome.case === "refusal") return throwCoreRefusal(outcome.value);
  throw new Error(
    "@tearleads/core walked a history page whose entries are no array",
  );
}
