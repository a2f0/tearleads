import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  RosterBindingsSource,
  RosterHydrationEventKind,
  RosterHydrationStatus,
} from "@tearleads/core";
import type { RosterProfileBinding } from "./rosterProfileDisplayNames";

type Bindings = ReadonlyArray<RosterProfileBinding>;

/**
 * One roster load's pull of the profiles this device holds no row for.
 *
 * Every organization member can read the Roster Profiles independent root, so
 * hydration starts `idle` whenever enabled (`disabled` only when explicitly
 * opted out). A load pulls at most once: a new member changes the binding key,
 * which starts a new load. A device that has not listed the container yet
 * waits for its container listing to change, then pulls. A listing change
 * during a pass is remembered, so a pass that found no container retries at
 * once instead of waiting for another change. A pass that stops at a profile
 * the SQLite worker kept refusing behind another tab's transaction waits a
 * moment, then pulls the profiles it did not reach (#3360). Each pass has its
 * own `attempt`.
 */
export type RosterProfileHydration =
  | { readonly status: "disabled" }
  | { readonly status: "idle" }
  | { readonly status: "awaitingContainer"; readonly bindings: Bindings }
  | {
      readonly status: "running";
      readonly attempt: number;
      readonly bindings: Bindings;
      readonly containersChanged: boolean;
    }
  | {
      readonly status: "waitingBusy";
      readonly attempt: number;
      readonly bindings: Bindings;
    }
  | { readonly status: "done" };

export type RosterProfileHydrationEvent =
  /** A load found roster profiles with no local row. */
  | { readonly type: "profilesMissing"; readonly bindings: Bindings }
  /** The device's container listing changed. */
  | { readonly type: "containersChanged" }
  /** The pass found no Roster Profiles container on this device. */
  | { readonly type: "containerMissing" }
  /** The pass tried every profile it was given. */
  | { readonly type: "finished" }
  /** The pass stopped at a busy refusal; `bindings` are what it did not reach. */
  | { readonly type: "busy"; readonly bindings: Bindings }
  /** The pause after a busy refusal ended. */
  | { readonly type: "busyPauseEnded" };

export function initialRosterProfileHydration(
  enabled = true,
): RosterProfileHydration {
  return enabled ? { status: "idle" } : { status: "disabled" };
}

function encodeHydrationState(state: RosterProfileHydration): {
  currentAttempt: number;
  currentContainersChanged: boolean;
  status: RosterHydrationStatus;
} {
  switch (state.status) {
    case "disabled":
      return {
        currentAttempt: 0,
        currentContainersChanged: false,
        status: RosterHydrationStatus.DISABLED,
      };
    case "idle":
      return {
        currentAttempt: 0,
        currentContainersChanged: false,
        status: RosterHydrationStatus.IDLE,
      };
    case "awaitingContainer":
      return {
        currentAttempt: 0,
        currentContainersChanged: false,
        status: RosterHydrationStatus.AWAITING_CONTAINER,
      };
    case "running":
      return {
        currentAttempt: state.attempt,
        currentContainersChanged: state.containersChanged,
        status: RosterHydrationStatus.RUNNING,
      };
    case "waitingBusy":
      return {
        currentAttempt: state.attempt,
        currentContainersChanged: false,
        status: RosterHydrationStatus.WAITING_BUSY,
      };
    case "done":
      return {
        currentAttempt: 0,
        currentContainersChanged: false,
        status: RosterHydrationStatus.DONE,
      };
  }
}

function encodeHydrationEvent(event: RosterProfileHydrationEvent): {
  eventHasBindings: boolean;
  eventKind: RosterHydrationEventKind;
} {
  switch (event.type) {
    case "profilesMissing":
      return {
        eventHasBindings: event.bindings.length > 0,
        eventKind: RosterHydrationEventKind.PROFILES_MISSING,
      };
    case "containersChanged":
      return {
        eventHasBindings: false,
        eventKind: RosterHydrationEventKind.CONTAINERS_CHANGED,
      };
    case "containerMissing":
      return {
        eventHasBindings: false,
        eventKind: RosterHydrationEventKind.CONTAINER_MISSING,
      };
    case "finished":
      return {
        eventHasBindings: false,
        eventKind: RosterHydrationEventKind.FINISHED,
      };
    case "busy":
      return {
        eventHasBindings: event.bindings.length > 0,
        eventKind: RosterHydrationEventKind.BUSY,
      };
    case "busyPauseEnded":
      return {
        eventHasBindings: false,
        eventKind: RosterHydrationEventKind.BUSY_PAUSE_ENDED,
      };
  }
}

function resolveHydrationBindings(
  state: RosterProfileHydration,
  event: RosterProfileHydrationEvent,
  source: RosterBindingsSource,
): Bindings {
  if (
    source === RosterBindingsSource.USE_EVENT &&
    (event.type === "profilesMissing" || event.type === "busy")
  ) {
    return event.bindings;
  }
  if (
    source === RosterBindingsSource.KEEP_STATE &&
    (state.status === "awaitingContainer" ||
      state.status === "running" ||
      state.status === "waitingBusy")
  ) {
    return state.bindings;
  }
  throw new Error("Roster profile hydration transition missing bindings");
}

export function transitionRosterProfileHydration(
  state: RosterProfileHydration,
  event: RosterProfileHydrationEvent,
): RosterProfileHydration {
  const response =
    getRustSliceViewModelClient().transitionRosterProfileHydration({
      ...encodeHydrationState(state),
      ...encodeHydrationEvent(event),
    });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case RosterHydrationStatus.DISABLED:
      return { status: "disabled" };
    case RosterHydrationStatus.IDLE:
      return { status: "idle" };
    case RosterHydrationStatus.DONE:
      return { status: "done" };
    case RosterHydrationStatus.AWAITING_CONTAINER:
      return {
        bindings: resolveHydrationBindings(
          state,
          event,
          response.bindingsSource,
        ),
        status: "awaitingContainer",
      };
    case RosterHydrationStatus.RUNNING:
      return {
        attempt: response.attempt,
        bindings: resolveHydrationBindings(
          state,
          event,
          response.bindingsSource,
        ),
        containersChanged: response.containersChanged,
        status: "running",
      };
    case RosterHydrationStatus.WAITING_BUSY:
      return {
        attempt: response.attempt,
        bindings: resolveHydrationBindings(
          state,
          event,
          response.bindingsSource,
        ),
        status: "waitingBusy",
      };
    default:
      throw new Error(
        `Unexpected roster profile hydration status: ${response.status}`,
      );
  }
}
