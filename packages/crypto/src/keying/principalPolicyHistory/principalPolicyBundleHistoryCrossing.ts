import { ordered } from "../../principalState/principalCollectionKeying";
import {
  type ArtifactJson,
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  crossEntry,
} from "../principalPolicy/principalPolicyCrossing";
import {
  STEP_BOUND,
  type StreamedPolicyEntry,
  streamDetachedEntry,
} from "../principalPolicy/principalPolicyStreamCrossing";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyStateChainEntry,
} from "../principalPolicy/principalPolicyTypes";
import { unpackDigest } from "../transparency/transparencyWire";
import { asHashedSignature } from "./principalPolicyHistoryReferenceCrossing";

/*
 * How a whole policy bundle's states cross into `@tearleads/core` to be held
 * to a verified history (`verify_bundle_history` there): in runs of entries,
 * each given the history index the run before left. Oversized entries or
 * non-standard signatures stream through `StepPrincipalPolicy` into detached
 * summaries in exact sequence order. No signature is replayed.
 */

/** The verified history a bundle is held to. */
export interface BundleHistoryScope {
  readonly principalType: string;
  readonly principalId: string;
  readonly indexRootHash: string;
}

function fault(what: string): never {
  throw new Error(`@tearleads/core ${what}`);
}

interface Run {
  readonly artifact: ArtifactJson;
  readonly given: readonly StreamedPolicyEntry[];
  readonly more: boolean;
}

const SINGLE_INLINE_ENTRY_BUDGET = MAX_KEYING_ARTIFACT_JSON_LENGTH - 8 * 1024;

function runPayload(
  scope: BundleHistoryScope,
  given: readonly StreamedPolicyEntry[],
  firstVersion: number,
  indexFrontier: readonly (string | null)[],
  more: boolean,
) {
  return {
    principalType: scope.principalType,
    principalId: scope.principalId,
    firstVersion,
    entries: given.map(({ crossed }) => crossed),
    indexFrontier,
    ...(more ? {} : { expectedRootHash: scope.indexRootHash }),
  };
}

/**
 * The most leading entries of `rest` that fit one request, as they cross.
 * `hasAfter` says more raw entries follow `rest` in the bundle.
 */
function nextInlineRun(
  scope: BundleHistoryScope,
  rest: readonly StreamedPolicyEntry[],
  firstVersion: number,
  indexFrontier: readonly (string | null)[],
  hasAfter: boolean,
): Run | null {
  for (let count = rest.length; count >= 1; count = Math.ceil(count / 2)) {
    const given = rest.slice(0, count);
    const more = hasAfter || count < rest.length;
    const artifact = artifactIfItFits(
      runPayload(scope, given, firstVersion, indexFrontier, more),
    );
    if (artifact) return { artifact, given, more };
    if (count === 1) break;
  }
  return null;
}

/** One run through the core: its entries normalized, and the index behind it. */
function verifyRun(run: Run) {
  const { outcome } = principalKeyingClient.verifyPrincipalPolicyBundleHistory({
    run: run.artifact,
    more: run.more,
  });
  if (outcome.case === "refusal" || outcome.case === undefined) {
    return throwCoreRefusal(outcome.value);
  }
  // Only the bundle's last run is answered as the bundle.
  if ((outcome.case === "pending") !== run.more) {
    return fault("answered a bundle history run as another run of it");
  }
  const walked = outcome.value;
  if (walked.entries.length !== run.given.length) {
    return fault("answered for a bundle history run it was not given");
  }
  const entries = run.given.map((entry, place) => {
    const order = walked.entries[place];
    if (!order || !entry.state) {
      return fault("lost a bundle history entry");
    }
    return {
      state: entry.state,
      projection: entry.detached
        ? [...entry.projection]
        : ordered(entry.projection, order.projection),
      grants: entry.detached
        ? [...entry.grants]
        : ordered(entry.grants, order.grants),
    };
  });
  const frontier = walked.frontier.map((level) =>
    level.byteLength === 0 ? null : unpackDigest(level),
  );
  return { entries, frontier };
}

/**
 * The bundle's entries, normalized, once the core accepts each as a state
 * of the history's principal in its place and the index over all of them as
 * the history's. Always executes in `@tearleads/core`, streaming oversized
 * entries through `StepPrincipalPolicy` when needed.
 */
export function verifyBundleHistoryInCore(
  scope: BundleHistoryScope,
  entries: readonly PrincipalPolicyStateChainEntry[],
): NormalizedPrincipalPolicyStateChainEntry[] {
  const accepted: NormalizedPrincipalPolicyStateChainEntry[] = [];
  let frontier: readonly (string | null)[] = [];
  let pending: StreamedPolicyEntry[] = [];

  const flushPending = (hasAfter: boolean) => {
    let rest = pending;
    while (rest.length > 0) {
      const run = nextInlineRun(
        scope,
        rest,
        accepted.length + 1,
        frontier,
        hasAfter,
      );
      if (!run) {
        throw new Error("unexpected oversized entry in inline bundle run");
      }
      rest = rest.slice(run.given.length);
      const verified = verifyRun(run);
      accepted.push(...verified.entries);
      frontier = verified.frontier;
    }
    pending = [];
  };

  for (let index = 0; index < entries.length; index += 1) {
    const raw = entries[index];
    if (raw === undefined) continue;
    const inline = crossEntry(raw, asHashedSignature);
    if (inline) {
      const candidate: StreamedPolicyEntry = { ...inline, detached: false };
      const more = index + 1 < entries.length;
      if (
        artifactIfItFits(
          runPayload(scope, [candidate], index + 1, frontier, more),
          SINGLE_INLINE_ENTRY_BUDGET,
        )
      ) {
        pending.push(candidate);
        continue;
      }
    }
    if (pending.length > 0) {
      flushPending(true);
    }
    const streamed = streamDetachedEntry(raw, {
      crossSignature: asHashedSignature,
      enforceLeafBound: true,
    });
    const more = index + 1 < entries.length;
    const artifact = encodeArtifactJson(
      runPayload(scope, [streamed], accepted.length + 1, frontier, more),
      STEP_BOUND,
    );
    const verified = verifyRun({ artifact, given: [streamed], more });
    accepted.push(...verified.entries);
    frontier = verified.frontier;
  }

  if (pending.length > 0) {
    flushPending(false);
  }
  return accepted;
}
