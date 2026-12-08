import { ordered } from "../../principalState/principalCollectionKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  type CrossedPolicyEntry,
  crossEntry,
} from "../principalPolicy/principalPolicyCrossing";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyStateChainEntry,
} from "../principalPolicy/principalPolicyTypes";
import { unpackDigest } from "../transparency/transparencyWire";
import { asHashedSignature } from "./principalPolicyHistoryReferenceCrossing";

/*
 * How a whole policy bundle's states cross into `@tearleads/core` to be held
 * to a verified history (`verify_bundle_history` there): in runs of entries,
 * each given the history index the run before left. The core checks each
 * state's commitments, principal, and place, and that the index over all of
 * them is the history's. No signature is replayed.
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

/**
 * The most leading entries of `rest` that fit one request, as they cross.
 * The bundle's last run names the history's root.
 */
function nextRun(
  scope: BundleHistoryScope,
  rest: readonly CrossedPolicyEntry[],
  firstVersion: number,
  indexFrontier: readonly (string | null)[],
) {
  for (let count = rest.length; count >= 1; count = Math.ceil(count / 2)) {
    const given = rest.slice(0, count);
    const more = count < rest.length;
    const artifact = artifactIfItFits({
      principalType: scope.principalType,
      principalId: scope.principalId,
      firstVersion,
      entries: given.map(({ crossed }) => crossed),
      indexFrontier,
      ...(more ? {} : { expectedRootHash: scope.indexRootHash }),
    });
    if (artifact) return { artifact, given, more };
    if (count === 1) break;
  }
  return null;
}

type Run = NonNullable<ReturnType<typeof nextRun>>;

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
  const { run: walked, index } = outcome.value;
  if (!walked || !index || walked.entries.length !== run.given.length) {
    return fault("answered for a bundle history run it was not given");
  }
  const entries = run.given.map((entry, place) => {
    const order = walked.entries[place];
    if (!order || !entry.state) {
      return fault("lost a bundle history entry");
    }
    return {
      state: entry.state,
      projection: ordered(entry.projection, order.projection),
      grants: ordered(entry.grants, order.grants),
    };
  });
  const frontier = index.frontier.map((level) =>
    level.byteLength === 0 ? null : unpackDigest(level),
  );
  return { entries, frontier };
}

/** The entries of a bundle as they cross, or null if one must not cross. */
function crossEntries(
  entries: readonly PrincipalPolicyStateChainEntry[],
): CrossedPolicyEntry[] | null {
  const crossed: CrossedPolicyEntry[] = [];
  for (const entry of entries) {
    // A leaf covers a state's signature as it is.
    const one = crossEntry(entry, asHashedSignature);
    if (!one) return null;
    crossed.push(one);
  }
  return crossed;
}

/**
 * The bundle's entries, normalized, once the core accepts each as a state
 * of the history's principal in its place and the index over all of them as
 * the history's; or null if an entry cannot cross. Throws the core's
 * refusal.
 */
export function verifyBundleHistoryInCore(
  scope: BundleHistoryScope,
  entries: readonly PrincipalPolicyStateChainEntry[],
): NormalizedPrincipalPolicyStateChainEntry[] | null {
  const accepted: NormalizedPrincipalPolicyStateChainEntry[] = [];
  let frontier: readonly (string | null)[] = [];
  let rest: readonly CrossedPolicyEntry[] | null = crossEntries(entries);
  while (rest && rest.length > 0) {
    const run = nextRun(scope, rest, accepted.length + 1, frontier);
    if (!run) return null;
    rest = rest.slice(run.given.length);
    const verified = verifyRun(run);
    accepted.push(...verified.entries);
    frontier = verified.frontier;
  }
  return rest ? accepted : null;
}
