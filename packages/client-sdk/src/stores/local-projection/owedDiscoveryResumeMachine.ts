import {
  type ClientSyncServiceClient,
  createClientSyncServiceClient,
  OwedDiscoveryResumeEventKind,
  OwedDiscoveryResumeStatus,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let syncClient: ClientSyncServiceClient | null = null;

function getSyncClient(): ClientSyncServiceClient {
  syncClient ??= createClientSyncServiceClient(defaultCoreTransport);
  return syncClient;
}

/**
 * Decides when a start lists the document lanes an earlier boot left owed,
 * backed by `tearleads-client` (`ClientSyncService.TransitionOwedDiscoveryResume`).
 */
export type OwedDiscoveryResumeState =
  | { readonly status: "awaiting-hydration" }
  | { readonly status: "awaiting-acknowledgement"; readonly attempt: number }
  | { readonly status: "done" };

interface ConnectionObservation {
  /** The connection generation advanced, or its catch-up is latched. */
  readonly acknowledged: boolean;
  readonly pendingConnectAttempt: number | undefined;
}

export type OwedDiscoveryResumeEvent =
  | ({ readonly type: "hydrated" } & ConnectionObservation)
  | ({ readonly type: "runtime" } & ConnectionObservation)
  | { readonly type: "reset" };

export const INITIAL_OWED_DISCOVERY_RESUME: OwedDiscoveryResumeState = {
  status: "awaiting-hydration",
};

const DONE: OwedDiscoveryResumeState = { status: "done" };

function toProtoStatus(
  state: OwedDiscoveryResumeState,
): OwedDiscoveryResumeStatus {
  switch (state.status) {
    case "awaiting-hydration":
      return OwedDiscoveryResumeStatus.AWAITING_HYDRATION;
    case "awaiting-acknowledgement":
      return OwedDiscoveryResumeStatus.AWAITING_ACKNOWLEDGEMENT;
    case "done":
      return OwedDiscoveryResumeStatus.DONE;
  }
}

export function transitionOwedDiscoveryResume(
  state: OwedDiscoveryResumeState,
  event: OwedDiscoveryResumeEvent,
): { readonly resume: boolean; readonly state: OwedDiscoveryResumeState } {
  const eventKind =
    event.type === "reset"
      ? OwedDiscoveryResumeEventKind.RESET
      : event.type === "hydrated"
        ? OwedDiscoveryResumeEventKind.HYDRATED
        : OwedDiscoveryResumeEventKind.RUNTIME;
  const response = getSyncClient().transitionOwedDiscoveryResume({
    acknowledged: event.type === "reset" ? false : event.acknowledged,
    attempt:
      state.status === "awaiting-acknowledgement"
        ? BigInt(Math.max(0, Math.trunc(state.attempt)))
        : 0n,
    eventKind,
    hasPendingConnectAttempt:
      event.type !== "reset" && event.pendingConnectAttempt !== undefined,
    pendingConnectAttempt:
      event.type !== "reset" && event.pendingConnectAttempt !== undefined
        ? BigInt(Math.max(0, Math.trunc(event.pendingConnectAttempt)))
        : 0n,
    status: toProtoStatus(state),
  });
  switch (response.status) {
    case OwedDiscoveryResumeStatus.AWAITING_HYDRATION:
      return { resume: response.resume, state: INITIAL_OWED_DISCOVERY_RESUME };
    case OwedDiscoveryResumeStatus.AWAITING_ACKNOWLEDGEMENT:
      return {
        resume: response.resume,
        state: {
          attempt: Number(response.attempt),
          status: "awaiting-acknowledgement",
        },
      };
    default:
      return { resume: response.resume, state: DONE };
  }
}

/**
 * Applies one event to the holder's state, latching the resume for the
 * holder to raise once its tree is published.
 */
export function stepOwedDiscoveryResume(
  holder: {
    owedDiscoveryResume: OwedDiscoveryResumeState;
    pendingOwedDiscovery: boolean;
  },
  event: OwedDiscoveryResumeEvent,
): void {
  const next = transitionOwedDiscoveryResume(holder.owedDiscoveryResume, event);
  holder.owedDiscoveryResume = next.state;
  if (next.resume) holder.pendingOwedDiscovery = true;
}
