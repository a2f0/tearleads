import { CatchUpEventKind, CatchUpStatus } from "@tearleads/core";
import { getRustSyncClient } from "../../data/shared/rustClient";

/**
 * Where the catch-up after an acknowledged connection stands, backed by
 * `tearleads-client` (`ClientSyncService.TransitionCatchUp`) and aligned with
 * `formal/tla/document-sync/CatchUpCoordination.tla`.
 */
export interface CatchUpWait {
  /** Ends the wait at once, as when the service stops. */
  readonly cancel: () => void;
  /** The containers known when the connection was acknowledged. */
  readonly knownContainerIds: ReadonlySet<string>;
  /** Settles when the catch-up this wait leads to has finished. */
  readonly promise: Promise<void>;
}

interface CatchUpListings {
  readonly acknowledgements: number;
  readonly listedSinceContainerIds: ReadonlySet<string>;
  readonly pendingGenerations: ReadonlyMap<string, number>;
  readonly wait: CatchUpWait;
}

export type CatchUpState =
  | { readonly status: "idle" }
  | (CatchUpListings & {
      readonly listedNowContainerIds: ReadonlySet<string>;
      readonly status: "awaitingCrawl" | "awaitingTurn";
    })
  | (CatchUpListings & {
      readonly status: "overdue";
    });

export type CatchUpEvent =
  | { readonly type: "acknowledged"; readonly wait: CatchUpWait }
  | { readonly type: "crawlSettled"; readonly wait: CatchUpWait }
  | { readonly type: "turnOverdue"; readonly wait: CatchUpWait }
  | { readonly containerId: string; readonly type: "opened" }
  | {
      readonly containerIds: ReadonlyArray<string>;
      readonly type: "alreadyOwed";
      readonly wait: CatchUpWait;
    }
  | {
      readonly acknowledgements: number;
      readonly containerIds: ReadonlyArray<string>;
      readonly pendingGenerations: ReadonlyMap<string, number>;
      readonly type: "listed";
      readonly wait: CatchUpWait;
    }
  | { readonly containerId: string; readonly type: "pendingDiscovery" }
  | { readonly type: "turnTaken"; readonly wait: CatchUpWait }
  | { readonly type: "stopped" };

export const IDLE_CATCH_UP: CatchUpState = { status: "idle" };

const STATE_WAIT_ID = 1n;
const EVENT_WAIT_ID = 2n;

function encodePendingGenerations(map: ReadonlyMap<string, number>) {
  return [...map.entries()].map(([containerId, generation]) => ({
    containerId,
    generation: BigInt(Math.max(0, Math.trunc(generation))),
  }));
}

function encodeState(state: CatchUpState) {
  if (state.status === "idle") {
    return {
      acknowledgements: 0n,
      listedNowContainerIds: [],
      listedSinceContainerIds: [],
      pendingGenerations: [],
      status: CatchUpStatus.IDLE,
      waitId: 0n,
    };
  }
  const status =
    state.status === "awaitingCrawl"
      ? CatchUpStatus.AWAITING_CRAWL
      : state.status === "awaitingTurn"
        ? CatchUpStatus.AWAITING_TURN
        : CatchUpStatus.OVERDUE;
  return {
    acknowledgements: BigInt(Math.max(0, Math.trunc(state.acknowledgements))),
    listedNowContainerIds:
      state.status === "overdue" ? [] : [...state.listedNowContainerIds],
    listedSinceContainerIds: [...state.listedSinceContainerIds],
    pendingGenerations: encodePendingGenerations(state.pendingGenerations),
    status,
    waitId: STATE_WAIT_ID,
  };
}

function resolveEventWaitId(
  currentWait: CatchUpWait | null,
  eventWait: CatchUpWait | null,
): bigint {
  if (eventWait === null) return 0n;
  return currentWait !== null && currentWait === eventWait
    ? STATE_WAIT_ID
    : EVENT_WAIT_ID;
}

function encodeEvent(state: CatchUpState, event: CatchUpEvent) {
  const currentWait = state.status === "idle" ? null : state.wait;
  switch (event.type) {
    case "acknowledged":
      return {
        eventKind: CatchUpEventKind.ACKNOWLEDGED,
        eventWait: event.wait,
        eventWaitId: resolveEventWaitId(currentWait, event.wait),
      };
    case "crawlSettled":
      return {
        eventKind: CatchUpEventKind.CRAWL_SETTLED,
        eventWait: event.wait,
        eventWaitId: resolveEventWaitId(currentWait, event.wait),
      };
    case "turnOverdue":
      return {
        eventKind: CatchUpEventKind.TURN_OVERDUE,
        eventWait: event.wait,
        eventWaitId: resolveEventWaitId(currentWait, event.wait),
      };
    case "opened":
      return {
        eventContainerId: event.containerId,
        eventKind: CatchUpEventKind.OPENED,
        eventWait: null,
        eventWaitId: 0n,
      };
    case "alreadyOwed":
      return {
        eventContainerIds: [...event.containerIds],
        eventKind: CatchUpEventKind.ALREADY_OWED,
        eventWait: event.wait,
        eventWaitId: resolveEventWaitId(currentWait, event.wait),
      };
    case "listed":
      return {
        eventAcknowledgements: BigInt(
          Math.max(0, Math.trunc(event.acknowledgements)),
        ),
        eventContainerIds: [...event.containerIds],
        eventKind: CatchUpEventKind.LISTED,
        eventPendingGenerations: encodePendingGenerations(
          event.pendingGenerations,
        ),
        eventWait: event.wait,
        eventWaitId: resolveEventWaitId(currentWait, event.wait),
      };
    case "pendingDiscovery":
      return {
        eventContainerId: event.containerId,
        eventKind: CatchUpEventKind.PENDING_DISCOVERY,
        eventWait: null,
        eventWaitId: 0n,
      };
    case "turnTaken":
      return {
        eventKind: CatchUpEventKind.TURN_TAKEN,
        eventWait: event.wait,
        eventWaitId: resolveEventWaitId(currentWait, event.wait),
      };
    case "stopped":
      return {
        eventKind: CatchUpEventKind.STOPPED,
        eventWait: null,
        eventWaitId: 0n,
      };
  }
}

export function transitionCatchUp(
  state: CatchUpState,
  event: CatchUpEvent,
): CatchUpState {
  const encoded = encodeEvent(state, event);
  const response = getRustSyncClient().transitionCatchUp({
    eventAcknowledgements: encoded.eventAcknowledgements ?? 0n,
    eventContainerId: encoded.eventContainerId ?? "",
    eventContainerIds: encoded.eventContainerIds ?? [],
    eventKind: encoded.eventKind,
    eventPendingGenerations: encoded.eventPendingGenerations ?? [],
    eventWaitId: encoded.eventWaitId,
    state: encodeState(state),
  });
  if (!response.changed) {
    return state;
  }
  const next = response.state;
  if (!next || next.status === CatchUpStatus.IDLE) {
    return IDLE_CATCH_UP;
  }
  const currentWait = state.status === "idle" ? null : state.wait;
  const wait =
    next.waitId === STATE_WAIT_ID && currentWait !== null
      ? currentWait
      : encoded.eventWait;
  if (wait === null) {
    throw new Error(
      "@tearleads/core returned a non-idle catch-up state without a wait handle",
    );
  }
  const pendingGenerations = new Map<string, number>();
  for (const entry of next.pendingGenerations) {
    pendingGenerations.set(entry.containerId, Number(entry.generation));
  }
  const listings: CatchUpListings = {
    acknowledgements: Number(next.acknowledgements),
    listedSinceContainerIds: new Set(next.listedSinceContainerIds),
    pendingGenerations,
    wait,
  };
  if (next.status === CatchUpStatus.OVERDUE) {
    return { ...listings, status: "overdue" };
  }
  return {
    ...listings,
    listedNowContainerIds: new Set(next.listedNowContainerIds),
    status:
      next.status === CatchUpStatus.AWAITING_CRAWL
        ? "awaitingCrawl"
        : "awaitingTurn",
  };
}

/** The one place the catch-up's state is written. */
export function dispatchCatchUp(
  state: { catchUp: CatchUpState },
  event: CatchUpEvent,
): void {
  state.catchUp = transitionCatchUp(state.catchUp, event);
}

/**
 * The containers listed since `wait`'s acknowledgement, while `wait` is the
 * current catch-up's.
 */
export function listedSinceAcknowledgement(
  state: CatchUpState,
  wait: CatchUpWait,
): ReadonlySet<string> {
  return state.status !== "idle" && state.wait === wait
    ? state.listedSinceContainerIds
    : new Set();
}

/**
 * Whether an unforced listing of `containerId` waits for the catch-up, in
 * the lane's queue or in a root sweep.
 */
export function defersToCatchUp(
  state: CatchUpState,
  containerId: string,
): boolean {
  return (
    (state.status === "awaitingCrawl" || state.status === "awaitingTurn") &&
    !state.listedNowContainerIds.has(containerId) &&
    state.wait.knownContainerIds.has(containerId)
  );
}
