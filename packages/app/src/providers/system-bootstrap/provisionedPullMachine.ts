import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  ProvisionedPullEventKind,
  ProvisionedPullStatus,
} from "@tearleads/core";

// The poll for system containers born with the organization (Trash), as an
// explicit state machine backed by `tearleads-viewmodels`.
// useProvisionedSystemContainerPull runs the effects; nothing here touches
// React or the store.
//
// One machine exists per store, organization and slot set for the provider's
// lifetime, which is one page load. Each effect run of the hook is a
// `sequence`; its cleanup cancels it back to `idle`, which keeps what the
// earlier sequences spent, including a pull still in flight. Pulls are
// sequential across sequences: the next one starts only once the last one
// settled. So however often the hook re-runs during a load, the poll for one
// organization sends at most PROVISIONED_PULL_LISTING_LIMIT root-lane
// listings, and its timer ticks at most PROVISIONED_PULL_TICK_LIMIT times. An
// organization whose tree never holds the slot (an account whose registration
// provisioned no Trash) is `abandoned` and not polled again in that load; the
// normal tree crawl still applies the slot if it appears.

/** Identity of one effect run, or of one root-lane pull. */
export type ProvisionedPullTag = object;

export const PROVISIONED_PULL_LISTING_LIMIT = 2;
export const PROVISIONED_PULL_TICK_LIMIT = 40;
export const PROVISIONED_PULL_INTERVAL_MS = 250;

interface ProvisionedPullBudget {
  /** Settled pulls that reached the listing path. */
  readonly listings: number;
  /** The pull in flight, whichever sequence started it. */
  readonly pull: ProvisionedPullTag | null;
  readonly ticks: number;
}

export type ProvisionedPullState =
  /** No sequence is running. Holds what earlier sequences spent. */
  | ({ readonly status: "idle" } & ProvisionedPullBudget)
  /** Re-reading local SQLite before deciding whether to poll. */
  | ({
      readonly status: "surfacing";
      readonly sequence: ProvisionedPullTag;
    } & ProvisionedPullBudget)
  /** The timer runs. */
  | ({
      readonly status: "polling";
      readonly sequence: ProvisionedPullTag;
    } & ProvisionedPullBudget)
  /** Every provisioned slot is in the tree. */
  | { readonly status: "settled" }
  /** The budget ran out with these slots still missing. */
  | {
      readonly status: "abandoned";
      readonly listings: number;
      readonly missingSlots: ReadonlyArray<string>;
    };

export type ProvisionedPullEvent =
  /** An effect run found a provisioned slot missing. */
  | { readonly type: "start"; readonly sequence: ProvisionedPullTag }
  /** The effect run was cleaned up. */
  | { readonly type: "cancel"; readonly sequence: ProvisionedPullTag }
  /** The local re-read finished; these slots are still missing. */
  | {
      readonly type: "surfaced";
      readonly missingSlots: ReadonlyArray<string>;
      readonly sequence: ProvisionedPullTag;
    }
  /**
   * The timer fired (or polling began). `pull` is the tag a pull started on
   * this tick would carry.
   */
  | {
      readonly type: "tick";
      readonly missingSlots: ReadonlyArray<string>;
      readonly pull: ProvisionedPullTag;
      readonly sequence: ProvisionedPullTag;
    }
  /**
   * A pull finished. `listed` is false when the store could not list at all
   * (it returned false without a request); a rejected pull did reach it.
   */
  | {
      readonly type: "pull-settled";
      readonly listed: boolean;
      readonly pull: ProvisionedPullTag;
    };

export const INITIAL_PROVISIONED_PULL_STATE: ProvisionedPullState = {
  listings: 0,
  pull: null,
  status: "idle",
  ticks: 0,
};

function toProtoStatus(state: ProvisionedPullState): ProvisionedPullStatus {
  switch (state.status) {
    case "idle":
      return ProvisionedPullStatus.IDLE;
    case "surfacing":
      return ProvisionedPullStatus.SURFACING;
    case "polling":
      return ProvisionedPullStatus.POLLING;
    case "settled":
      return ProvisionedPullStatus.SETTLED;
    case "abandoned":
      return ProvisionedPullStatus.ABANDONED;
  }
}

function toProtoEvent(event: ProvisionedPullEvent): ProvisionedPullEventKind {
  switch (event.type) {
    case "start":
      return ProvisionedPullEventKind.START;
    case "cancel":
      return ProvisionedPullEventKind.CANCEL;
    case "surfaced":
      return ProvisionedPullEventKind.SURFACED;
    case "tick":
      return ProvisionedPullEventKind.TICK;
    case "pull-settled":
      return ProvisionedPullEventKind.PULL_SETTLED;
    default:
      return assertNever(event);
  }
}

function currentSequence(
  state: ProvisionedPullState,
): ProvisionedPullTag | null {
  return state.status === "surfacing" || state.status === "polling"
    ? state.sequence
    : null;
}

function currentPull(state: ProvisionedPullState): ProvisionedPullTag | null {
  return state.status === "idle" ||
    state.status === "surfacing" ||
    state.status === "polling"
    ? state.pull
    : null;
}

function resolveNextPull(
  hasPull: boolean,
  useEventPull: boolean,
  prevPull: ProvisionedPullTag | null,
  event: ProvisionedPullEvent,
): ProvisionedPullTag | null {
  if (!hasPull) return null;
  if (useEventPull && event.type === "tick") return event.pull;
  return prevPull;
}

function decodeProvisionedPullState(
  status: ProvisionedPullStatus,
  listings: number,
  ticks: number,
  pull: ProvisionedPullTag | null,
  sequence: ProvisionedPullTag | null,
  missingSlots: ReadonlyArray<string>,
): ProvisionedPullState {
  switch (status) {
    case ProvisionedPullStatus.IDLE:
      return { listings, pull, status: "idle", ticks };
    case ProvisionedPullStatus.SURFACING:
      if (!sequence) throw new Error("Missing sequence for surfacing state");
      return { listings, pull, sequence, status: "surfacing", ticks };
    case ProvisionedPullStatus.POLLING:
      if (!sequence) throw new Error("Missing sequence for polling state");
      return { listings, pull, sequence, status: "polling", ticks };
    case ProvisionedPullStatus.SETTLED:
      return { status: "settled" };
    case ProvisionedPullStatus.ABANDONED:
      return { listings, missingSlots, status: "abandoned" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected ProvisionedPullStatus: ${String(status)}`,
      );
  }
}

function resolveMissingSlots(
  useEventMissingSlots: boolean,
  state: ProvisionedPullState,
  event: ProvisionedPullEvent,
): ReadonlyArray<string> {
  if (
    useEventMissingSlots &&
    (event.type === "surfaced" || event.type === "tick")
  ) {
    return event.missingSlots;
  }
  return state.status === "abandoned" ? state.missingSlots : [];
}

/**
 * Pure transition. Returns the same reference when an event changes nothing,
 * so the hook can tell a pull was started by comparing the `pull` tags.
 */
export function transitionProvisionedPull(
  state: ProvisionedPullState,
  event: ProvisionedPullEvent,
): ProvisionedPullState {
  const prevSequence = currentSequence(state);
  const prevPull = currentPull(state);
  const hasBudget =
    state.status === "idle" ||
    state.status === "surfacing" ||
    state.status === "polling";
  const response = getRustRuntimeViewModelClient().transitionProvisionedPull({
    eventKind: toProtoEvent(event),
    hasMissingSlots:
      event.type === "surfaced" || event.type === "tick"
        ? event.missingSlots.length > 0
        : false,
    hasPull: prevPull !== null,
    listed: event.type === "pull-settled" ? event.listed : false,
    listings: hasBudget || state.status === "abandoned" ? state.listings : 0,
    samePull:
      event.type === "pull-settled" &&
      prevPull !== null &&
      prevPull === event.pull,
    sameSequence:
      event.type !== "pull-settled" &&
      prevSequence !== null &&
      prevSequence === event.sequence,
    status: toProtoStatus(state),
    ticks: hasBudget ? state.ticks : 0,
  });
  if (!response.changed) return state;
  const nextSequence =
    response.useEventSequence && event.type !== "pull-settled"
      ? event.sequence
      : prevSequence;
  const nextPull = resolveNextPull(
    response.hasPull,
    response.useEventPull,
    prevPull,
    event,
  );
  return decodeProvisionedPullState(
    response.status,
    response.listings,
    response.ticks,
    nextPull,
    nextSequence,
    resolveMissingSlots(response.useEventMissingSlots, state, event),
  );
}

function assertNever(value: never): never {
  throw new Error(`Unhandled provisioned pull value: ${JSON.stringify(value)}`);
}
