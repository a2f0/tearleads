import {
  CoreUnacknowledgedCatchUpEffect,
  UnacknowledgedCatchUpEventKind,
  UnacknowledgedCatchUpStatus,
} from "@tearleads/core";
import { getRustSyncClient } from "../../data/shared/rustClient";

/**
 * Periodic catch-up scheduler for sessions that stay online and authenticated
 * without an acknowledged realtime connection, backed by `tearleads-client`.
 */
export type UnacknowledgedCatchUpState =
  | { readonly status: "stopped" }
  | { readonly status: "idle" }
  | { readonly status: "scheduled" }
  | { readonly status: "running"; readonly run: object };

export type UnacknowledgedCatchUpEvent =
  | { readonly type: "start"; readonly eligible: boolean }
  | { readonly type: "evaluate"; readonly eligible: boolean }
  | { readonly type: "sweep-started"; readonly run: object }
  | {
      readonly type: "timer-fired";
      readonly eligible: boolean;
      readonly run: object;
    }
  | {
      readonly type: "sweep-settled";
      readonly eligible: boolean;
      readonly run: object;
    }
  | { readonly type: "stop" };

export type UnacknowledgedCatchUpEffect =
  | "none"
  | "schedule"
  | "cancel"
  | "run";

export interface UnacknowledgedCatchUpTransition {
  readonly state: UnacknowledgedCatchUpState;
  readonly effect: UnacknowledgedCatchUpEffect;
}

/** Default interval between periodic HTTP catch-ups while unacknowledged. */
export const DEFAULT_UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS = 60_000;

export const STOPPED_UNACKNOWLEDGED_CATCH_UP: UnacknowledgedCatchUpState = {
  status: "stopped",
};

const IDLE_STATE: UnacknowledgedCatchUpState = { status: "idle" };
const SCHEDULED_STATE: UnacknowledgedCatchUpState = { status: "scheduled" };
const STATE_RUN_ID = 1n;
const EVENT_RUN_ID = 2n;

function toProtoStatus(
  state: UnacknowledgedCatchUpState,
): UnacknowledgedCatchUpStatus {
  switch (state.status) {
    case "stopped":
      return UnacknowledgedCatchUpStatus.STOPPED;
    case "idle":
      return UnacknowledgedCatchUpStatus.IDLE;
    case "scheduled":
      return UnacknowledgedCatchUpStatus.SCHEDULED;
    case "running":
      return UnacknowledgedCatchUpStatus.RUNNING;
  }
}

function fromProtoEffect(
  effect: CoreUnacknowledgedCatchUpEffect,
): UnacknowledgedCatchUpEffect {
  switch (effect) {
    case CoreUnacknowledgedCatchUpEffect.SCHEDULE:
      return "schedule";
    case CoreUnacknowledgedCatchUpEffect.CANCEL:
      return "cancel";
    case CoreUnacknowledgedCatchUpEffect.RUN:
      return "run";
    default:
      return "none";
  }
}

function encodeEvent(
  state: UnacknowledgedCatchUpState,
  event: UnacknowledgedCatchUpEvent,
) {
  const currentRun = state.status === "running" ? state.run : null;
  const resolveRunId = (run: object) =>
    currentRun !== null && currentRun === run ? STATE_RUN_ID : EVENT_RUN_ID;
  switch (event.type) {
    case "start":
      return {
        eligible: event.eligible,
        eventKind: UnacknowledgedCatchUpEventKind.START,
        eventRun: null,
        eventRunId: 0n,
      };
    case "evaluate":
      return {
        eligible: event.eligible,
        eventKind: UnacknowledgedCatchUpEventKind.EVALUATE,
        eventRun: null,
        eventRunId: 0n,
      };
    case "sweep-started":
      return {
        eligible: false,
        eventKind: UnacknowledgedCatchUpEventKind.SWEEP_STARTED,
        eventRun: event.run,
        eventRunId: resolveRunId(event.run),
      };
    case "timer-fired":
      return {
        eligible: event.eligible,
        eventKind: UnacknowledgedCatchUpEventKind.TIMER_FIRED,
        eventRun: event.run,
        eventRunId: resolveRunId(event.run),
      };
    case "sweep-settled":
      return {
        eligible: event.eligible,
        eventKind: UnacknowledgedCatchUpEventKind.SWEEP_SETTLED,
        eventRun: event.run,
        eventRunId: resolveRunId(event.run),
      };
    case "stop":
      return {
        eligible: false,
        eventKind: UnacknowledgedCatchUpEventKind.STOP,
        eventRun: null,
        eventRunId: 0n,
      };
  }
}

export function transitionUnacknowledgedCatchUp(
  state: UnacknowledgedCatchUpState,
  event: UnacknowledgedCatchUpEvent,
): UnacknowledgedCatchUpTransition {
  const encoded = encodeEvent(state, event);
  const currentRun = state.status === "running" ? state.run : null;
  const response = getRustSyncClient().transitionUnacknowledgedCatchUp({
    eligible: encoded.eligible,
    eventKind: encoded.eventKind,
    eventRunId: encoded.eventRunId,
    runId: currentRun === null ? 0n : STATE_RUN_ID,
    status: toProtoStatus(state),
  });
  const effect = fromProtoEffect(response.effect);
  switch (response.status) {
    case UnacknowledgedCatchUpStatus.STOPPED:
      return { effect, state: STOPPED_UNACKNOWLEDGED_CATCH_UP };
    case UnacknowledgedCatchUpStatus.IDLE:
      return { effect, state: IDLE_STATE };
    case UnacknowledgedCatchUpStatus.SCHEDULED:
      return { effect, state: SCHEDULED_STATE };
    case UnacknowledgedCatchUpStatus.RUNNING: {
      const run =
        response.runId === STATE_RUN_ID && currentRun !== null
          ? currentRun
          : encoded.eventRun;
      if (run === null) {
        throw new Error(
          "@tearleads/core returned a running unacknowledged catch-up state without a run token",
        );
      }
      return { effect, state: { run, status: "running" } };
    }
    default:
      return { effect, state };
  }
}
