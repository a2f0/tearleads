/**
 * Explicit state machine for the Agent Reviews run explorer. The page starts
 * `static` (server-rendered, every run); the client script enables the
 * filters, and each selection settles into `showing` or `empty` by how many
 * runs match. `clientScript.ts` embeds these functions by source, so each may
 * use only its parameters, built-ins, and other functions in this module.
 */

import type { ReviewsExplorerFilters } from "./reviewsExplorer";

export type ReviewsExplorerField = keyof ReviewsExplorerFilters;

export type ReviewsExplorerState =
  | { readonly status: "static" }
  | {
      readonly status: "showing";
      readonly filters: ReviewsExplorerFilters;
      readonly matched: number;
    }
  | { readonly status: "empty"; readonly filters: ReviewsExplorerFilters };

export type ReviewsExplorerEvent =
  | { readonly type: "enable" }
  | {
      readonly type: "select";
      readonly field: ReviewsExplorerField;
      readonly value: string;
    }
  | { readonly type: "reset" };

export function reviewsExplorerDefaults(): ReviewsExplorerFilters {
  return { repo: "all", reviewer: "all", effort: "all", source: "all" };
}

export function settleReviewsExplorer(
  filters: ReviewsExplorerFilters,
  matched: number,
): ReviewsExplorerState {
  return matched > 0
    ? { status: "showing", filters, matched }
    : { status: "empty", filters };
}

/**
 * The one transition function. `countMatches` must be pure: it reports how
 * many runs the given filters keep. A `select` or `reset` before `enable` is
 * ignored, and `enable` once enabled keeps the current filters.
 */
export function nextReviewsExplorer(
  state: ReviewsExplorerState,
  event: ReviewsExplorerEvent,
  countMatches: (filters: ReviewsExplorerFilters) => number,
): ReviewsExplorerState {
  switch (event.type) {
    case "enable": {
      if (state.status !== "static") return state;
      const filters = reviewsExplorerDefaults();
      return settleReviewsExplorer(filters, countMatches(filters));
    }
    case "select": {
      if (state.status === "static") return state;
      const filters = { ...state.filters, [event.field]: event.value };
      return settleReviewsExplorer(filters, countMatches(filters));
    }
    case "reset": {
      if (state.status === "static") return state;
      const filters = reviewsExplorerDefaults();
      return settleReviewsExplorer(filters, countMatches(filters));
    }
  }
}
