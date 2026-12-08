import {
  LoroRuntimeHealthEventKind,
  LoroRuntimeHealthStatus,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../shared/rustClient";

/**
 * Whether this realm's Loro runtime is fit to keep running (#3194), backed by
 * `tearleads-client` (`ClientSubsystemsService.TransitionLoroRuntimeHealth`).
 */
export type LoroRuntimeHealth =
  | { readonly status: "healthy" }
  | { readonly status: "restartRequired" }
  | { readonly status: "draining"; readonly drain: number }
  | { readonly status: "ready" };

export type LoroRuntimeHealthEvent =
  | { readonly type: "runtimeFailed" }
  | { readonly type: "restartRequested"; readonly drain: number }
  | { readonly type: "windowsDrained"; readonly drain: number }
  | { readonly type: "windowsReopened" };

export const LORO_RUNTIME_HEALTHY: LoroRuntimeHealth = { status: "healthy" };

function toProtoStatus(state: LoroRuntimeHealth): LoroRuntimeHealthStatus {
  switch (state.status) {
    case "healthy":
      return LoroRuntimeHealthStatus.HEALTHY;
    case "restartRequired":
      return LoroRuntimeHealthStatus.RESTART_REQUIRED;
    case "draining":
      return LoroRuntimeHealthStatus.DRAINING;
    case "ready":
      return LoroRuntimeHealthStatus.READY;
  }
}

function toProtoEvent(
  event: LoroRuntimeHealthEvent,
): LoroRuntimeHealthEventKind {
  switch (event.type) {
    case "runtimeFailed":
      return LoroRuntimeHealthEventKind.RUNTIME_FAILED;
    case "restartRequested":
      return LoroRuntimeHealthEventKind.RESTART_REQUESTED;
    case "windowsDrained":
      return LoroRuntimeHealthEventKind.WINDOWS_DRAINED;
    case "windowsReopened":
      return LoroRuntimeHealthEventKind.WINDOWS_REOPENED;
  }
}

export function transitionLoroRuntimeHealth(
  current: LoroRuntimeHealth,
  event: LoroRuntimeHealthEvent,
): LoroRuntimeHealth {
  const response = getRustSubsystemsClient().transitionLoroRuntimeHealth({
    currentDrain: current.status === "draining" ? current.drain : 0,
    eventDrain:
      event.type === "restartRequested" || event.type === "windowsDrained"
        ? event.drain
        : 0,
    eventKind: toProtoEvent(event),
    status: toProtoStatus(current),
  });
  if (!response.changed) return current;
  switch (response.status) {
    case LoroRuntimeHealthStatus.HEALTHY:
      return LORO_RUNTIME_HEALTHY;
    case LoroRuntimeHealthStatus.RESTART_REQUIRED:
      return { status: "restartRequired" };
    case LoroRuntimeHealthStatus.DRAINING:
      return { drain: response.drain, status: "draining" };
    case LoroRuntimeHealthStatus.READY:
      return { status: "ready" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected LoroRuntimeHealthStatus: ${String(response.status)}`,
      );
  }
}
