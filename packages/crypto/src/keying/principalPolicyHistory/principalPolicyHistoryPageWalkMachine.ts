import type { KeyingRefusal, SignatureObligation } from "@tearleads/core";
import type { NormalizedPrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyTypes";
import type { AppendedPrincipalHistoryIndex } from "./principalPolicyHistoryPageTypes";

/*
 * Where the walk of a history page stands, run by run.
 *
 * The TypeScript verified a page in a fixed order: every entry and link,
 * then that each state's signature can be checked, then the signatures, then
 * the local checkpoint. A page that crosses into `@tearleads/core` in
 * several runs is refused in that order: a refusal of an entry or a link
 * ends the walk where it is met, and any other is held here until every run
 * has been walked. Only a walk still `accepting` at its end holds a page.
 */

/** What an accepted run adds to the page. */
interface AcceptedRun {
  readonly entries: readonly NormalizedPrincipalPolicyStateChainEntry[];
  /** The identity bundle each entry's signer is committed to, or null. */
  readonly signerBundles: readonly (string | null)[];
  /** The signature of each state of the run. */
  readonly obligations: readonly SignatureObligation[];
  /** The history index behind the run. Null for a caller that keeps none. */
  readonly index: AppendedPrincipalHistoryIndex | null;
}

export type PageWalkState =
  | {
      /** Every run so far was accepted. */
      readonly status: "accepting";
      readonly entries: readonly NormalizedPrincipalPolicyStateChainEntry[];
      readonly signerBundles: readonly (string | null)[];
      readonly obligations: readonly SignatureObligation[];
      readonly index: AppendedPrincipalHistoryIndex | null;
    }
  | {
      /** A run was refused behind its signatures, which are checked first. */
      readonly status: "afterSignatures";
      readonly refusal: KeyingRefusal;
      readonly obligations: readonly SignatureObligation[];
    }
  | {
      /** A state's signature cannot be checked: no signature is. */
      readonly status: "unsigned";
      readonly refusal: KeyingRefusal;
    };

export type PageRunEvent =
  | ({ readonly type: "accepted" } & AcceptedRun)
  | {
      readonly type: "refusedAfterSignatures";
      readonly refusal: KeyingRefusal;
      readonly obligations: readonly SignatureObligation[];
    }
  | { readonly type: "unsigned"; readonly refusal: KeyingRefusal };

/** The walk before a page's first run. */
export function startPageWalk(
  index: AppendedPrincipalHistoryIndex | null,
): PageWalkState {
  return {
    status: "accepting",
    entries: [],
    signerBundles: [],
    obligations: [],
    index,
  };
}

/** The index behind a run: the run's frontier and root, and every node once. */
function appendedIndex(
  before: AppendedPrincipalHistoryIndex | null,
  run: AppendedPrincipalHistoryIndex | null,
): AppendedPrincipalHistoryIndex | null {
  if (!before || !run) return null;
  const nodes = new Map(before.nodes.map((node) => [node.hash, node]));
  for (const node of run.nodes) {
    if (!nodes.has(node.hash)) nodes.set(node.hash, node);
  }
  return {
    frontier: run.frontier,
    rootHash: run.rootHash,
    nodes: [...nodes.values()],
  };
}

/**
 * The walk behind one more run. The first refusal of a kind stands; a state
 * that cannot be checked comes ahead of a refusal reached behind the
 * signatures, and ends the collecting of signatures.
 */
export function pageWalkTransition(
  state: PageWalkState,
  event: PageRunEvent,
): PageWalkState {
  if (state.status === "unsigned") return state;
  if (event.type === "unsigned") {
    return { status: "unsigned", refusal: event.refusal };
  }
  const obligations = [...state.obligations, ...event.obligations];
  if (state.status === "afterSignatures") {
    return { ...state, obligations };
  }
  if (event.type === "refusedAfterSignatures") {
    return { status: "afterSignatures", refusal: event.refusal, obligations };
  }
  return {
    status: "accepting",
    entries: [...state.entries, ...event.entries],
    signerBundles: [...state.signerBundles, ...event.signerBundles],
    obligations,
    index: appendedIndex(state.index, event.index),
  };
}
