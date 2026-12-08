import { ordered } from "../../principalState/principalCollectionKeying";
import { SIGNATURE_TEXT_LENGTH } from "../../principalState/principalStateVerification";
import type { ArtifactJson } from "../core/artifactJson";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  artifactIfItFits,
  type CrossedPolicyEntry,
  crossEntry,
  HEAD_FIELDS,
} from "../principalPolicy/principalPolicyCrossing";
import {
  type CrossSignature,
  isObject,
  pick,
} from "../principalPolicy/principalPolicyStateCrossing";
import type { NormalizedPrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyTypes";
import type { PrincipalPolicyHistoryReferenceProof } from "./principalPolicyHistoryTypes";

/*
 * How entries selected from a verified history cross into `@tearleads/core`:
 * each with its reference and its proof, as many to a request as fit one.
 * The core checks each on its own, in order, so a selection in several
 * requests is refused where it is in one.
 */

/** The verified history a selection is from. */
export interface HistorySelection {
  readonly indexRootHash: string;
  readonly treeSize: number;
}

/**
 * A history leaf covers its state's signature, whatever it holds, and no
 * verifier of a selection checks one. So a signature crosses as it is if it
 * is no longer than a signature's text, and its state does not cross
 * otherwise: the leaf of a longer one is hashed as the TypeScript hashes it.
 */
export const asHashedSignature: CrossSignature = (signature) => {
  const short =
    typeof signature === "string"
      ? signature.length <= SIGNATURE_TEXT_LENGTH
      : typeof signature !== "object" || signature === null;
  return short ? { crossed: signature } : null;
};

interface CrossedItem {
  readonly crossed: unknown;
  readonly entry: CrossedPolicyEntry;
}

/** The most leading items of `rest` that fit one request, as they cross. */
function nextRequest(
  selection: HistorySelection,
  rest: readonly CrossedItem[],
): { artifact: ArtifactJson; given: readonly CrossedItem[] } | null {
  for (let count = rest.length; count >= 1; count = Math.ceil(count / 2)) {
    const given = rest.slice(0, count);
    const artifact = artifactIfItFits({
      ...selection,
      items: given.map(({ crossed }) => crossed),
    });
    if (artifact) return { artifact, given };
    if (count === 1) break;
  }
  return null;
}

/**
 * A proof as it crosses. A leaf index of negative zero is zero wherever a
 * proof is read, and JSON has no form for it, so it crosses as zero.
 */
function crossProof(proof: unknown): unknown {
  if (!isObject(proof)) return proof;
  const { leafIndex } = proof;
  return Object.is(leafIndex, -0) ? { ...proof, leafIndex: 0 } : proof;
}

/** The items of a selection as they cross, or null if one must not cross. */
function crossItems(
  selected: readonly PrincipalPolicyHistoryReferenceProof[],
): CrossedItem[] | null {
  const items: CrossedItem[] = [];
  for (const item of selected) {
    const entry = crossEntry(item.entry, asHashedSignature);
    if (!entry) return null;
    items.push({
      entry,
      crossed: {
        reference: pick(item.reference, HEAD_FIELDS),
        entry: entry.crossed,
        proof: crossProof(item.proof),
      },
    });
  }
  return items;
}

/** The items of one request, normalized as the core answers they stand. */
function acceptedItems(
  given: readonly CrossedItem[],
  artifact: ArtifactJson,
): NormalizedPrincipalPolicyStateChainEntry[] {
  const { outcome } =
    principalKeyingClient.verifyPrincipalPolicyHistoryReferences({
      selection: artifact,
    });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  if (outcome.value.entries.length !== given.length) {
    throw new Error(
      "@tearleads/core answered for history references it was not given",
    );
  }
  return given.map(({ entry }, index) => {
    const order = outcome.value.entries[index];
    if (!order || !entry.state) {
      throw new Error("@tearleads/core lost a selected history entry");
    }
    return {
      state: entry.state,
      projection: ordered(entry.projection, order.projection),
      grants: ordered(entry.grants, order.grants),
    };
  });
}

/**
 * The selected entries, normalized, once the core accepts each as the entry
 * its reference cites and as a leaf of the history's index; or null if the
 * selection cannot cross, which its caller then verifies as it always was.
 * Throws the core's refusal of the first item it refuses.
 */
export function selectHistoryEntriesInCore(
  selection: HistorySelection,
  selected: readonly PrincipalPolicyHistoryReferenceProof[],
): NormalizedPrincipalPolicyStateChainEntry[] | null {
  const accepted: NormalizedPrincipalPolicyStateChainEntry[] = [];
  let rest: readonly CrossedItem[] | null = crossItems(selected);
  while (rest && rest.length > 0) {
    const request = nextRequest(selection, rest);
    if (!request) return null;
    rest = rest.slice(request.given.length);
    accepted.push(...acceptedItems(request.given, request.artifact));
  }
  return rest ? accepted : null;
}
