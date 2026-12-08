import {
  LoroWindowDrainEventKind,
  LoroWindowDrainStatus,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../shared/rustClient";

/**
 * Whether a lifetime admits Loro read windows while its realm prepares to
 * restart (#3194), backed by `tearleads-client`.
 */
export type LoroWindowDrain =
  | { readonly status: "open" }
  | { readonly status: "draining"; readonly drain: number }
  | {
      readonly status: "holding";
      readonly drain: number;
      readonly drained: boolean;
    };

export type LoroWindowDrainEvent =
  | {
      readonly type: "drainRequested";
      readonly drain: number;
      readonly openWindows: number;
    }
  | { readonly type: "windowsClosed" }
  | { readonly type: "waitEnded"; readonly drain: number }
  | { readonly type: "holdEnded"; readonly drain: number };

export const LORO_WINDOW_DRAIN_OPEN: LoroWindowDrain = { status: "open" };

function toProtoStatus(state: LoroWindowDrain): LoroWindowDrainStatus {
  switch (state.status) {
    case "open":
      return LoroWindowDrainStatus.OPEN;
    case "draining":
      return LoroWindowDrainStatus.DRAINING;
    case "holding":
      return LoroWindowDrainStatus.HOLDING;
  }
}

function toProtoEvent(event: LoroWindowDrainEvent): LoroWindowDrainEventKind {
  switch (event.type) {
    case "drainRequested":
      return LoroWindowDrainEventKind.DRAIN_REQUESTED;
    case "windowsClosed":
      return LoroWindowDrainEventKind.WINDOWS_CLOSED;
    case "waitEnded":
      return LoroWindowDrainEventKind.WAIT_ENDED;
    case "holdEnded":
      return LoroWindowDrainEventKind.HOLD_ENDED;
  }
}

export function transitionLoroWindowDrain(
  current: LoroWindowDrain,
  event: LoroWindowDrainEvent,
): LoroWindowDrain {
  const response = getRustSubsystemsClient().transitionLoroWindowDrain({
    currentDrain: current.status === "open" ? 0 : current.drain,
    currentDrained: current.status === "holding" ? current.drained : false,
    eventDrain: event.type === "windowsClosed" ? 0 : event.drain,
    eventKind: toProtoEvent(event),
    openWindows:
      event.type === "drainRequested"
        ? Math.max(0, Math.trunc(event.openWindows))
        : 0,
    status: toProtoStatus(current),
  });
  if (!response.changed) return current;
  switch (response.status) {
    case LoroWindowDrainStatus.OPEN:
      return LORO_WINDOW_DRAIN_OPEN;
    case LoroWindowDrainStatus.DRAINING:
      return { drain: response.drain, status: "draining" };
    case LoroWindowDrainStatus.HOLDING:
      return {
        drain: response.drain,
        drained: response.drained,
        status: "holding",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected LoroWindowDrainStatus: ${String(response.status)}`,
      );
  }
}
