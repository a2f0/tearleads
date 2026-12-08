import {
  ConnectAttemptReleaseSource,
  ConnectAttemptWaitEventKind,
  ConnectAttemptWaitStatus,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../data/shared/rustClient";

/**
 * Work that the acknowledgement of a server-events connect attempt also does
 * waits for that attempt so it is not done twice. Backed by `tearleads-client`.
 */
export type ConnectAttemptWait<Request> =
  | { readonly status: "none" }
  | {
      readonly attempt: number;
      readonly request: Request;
      readonly status: "waiting";
    }
  | { readonly request: Request; readonly status: "yielded" };

export interface ConnectAttemptObservation {
  readonly acknowledged: boolean;
  readonly pendingConnectAttempt: number | undefined;
}

export type ConnectAttemptWaitEvent<Request> =
  | {
      readonly pendingConnectAttempt: number | undefined;
      readonly request: Request;
      readonly type: "hold";
    }
  | { readonly request: Request; readonly type: "yield" }
  | ({ readonly type: "observe" } & ConnectAttemptObservation)
  | { readonly type: "covered" }
  | { readonly type: "acknowledgementLost" }
  | { readonly type: "reset" };

export interface ConnectAttemptWaitTransition<Request> {
  readonly released: Request | undefined;
  readonly state: ConnectAttemptWait<Request>;
}

export const NO_CONNECT_ATTEMPT_WAIT: ConnectAttemptWait<never> = {
  status: "none",
};

function toProtoStatus<Request>(
  state: ConnectAttemptWait<Request>,
): ConnectAttemptWaitStatus {
  switch (state.status) {
    case "none":
      return ConnectAttemptWaitStatus.NONE;
    case "waiting":
      return ConnectAttemptWaitStatus.WAITING;
    case "yielded":
      return ConnectAttemptWaitStatus.YIELDED;
  }
}

function toProtoEvent<Request>(
  event: ConnectAttemptWaitEvent<Request>,
): ConnectAttemptWaitEventKind {
  switch (event.type) {
    case "hold":
      return ConnectAttemptWaitEventKind.HOLD;
    case "yield":
      return ConnectAttemptWaitEventKind.YIELD;
    case "observe":
      return ConnectAttemptWaitEventKind.OBSERVE;
    case "covered":
      return ConnectAttemptWaitEventKind.COVERED;
    case "acknowledgementLost":
      return ConnectAttemptWaitEventKind.ACKNOWLEDGEMENT_LOST;
    case "reset":
      return ConnectAttemptWaitEventKind.RESET;
  }
}

function resolveReleased<Request>(
  source: ConnectAttemptReleaseSource,
  state: ConnectAttemptWait<Request>,
  event: ConnectAttemptWaitEvent<Request>,
): Request | undefined {
  if (
    source === ConnectAttemptReleaseSource.EVENT_REQUEST &&
    event.type === "hold"
  ) {
    return event.request;
  }
  if (
    source === ConnectAttemptReleaseSource.STATE_REQUEST &&
    state.status !== "none"
  ) {
    return state.request;
  }
  return undefined;
}

function resolveHeldRequest<Request>(
  useEventRequest: boolean,
  state: ConnectAttemptWait<Request>,
  event: ConnectAttemptWaitEvent<Request>,
): Request {
  if (useEventRequest && (event.type === "hold" || event.type === "yield")) {
    return event.request;
  }
  if (state.status !== "none") {
    return state.request;
  }
  throw new Error("@tearleads/core transitioned to held state without request");
}

export function transitionConnectAttemptWait<Request>(
  state: ConnectAttemptWait<Request>,
  event: ConnectAttemptWaitEvent<Request>,
): ConnectAttemptWaitTransition<Request> {
  const response = getRustSubsystemsClient().transitionConnectAttemptWait({
    acknowledged: event.type === "observe" ? event.acknowledged : false,
    currentAttempt: state.status === "waiting" ? state.attempt : 0,
    eventKind: toProtoEvent(event),
    pendingConnectAttempt:
      event.type === "hold" || event.type === "observe"
        ? event.pendingConnectAttempt
        : undefined,
    status: toProtoStatus(state),
  });
  const released = resolveReleased(response.releaseSource, state, event);
  if (!response.changed) {
    return { released, state };
  }
  switch (response.status) {
    case ConnectAttemptWaitStatus.NONE:
      return { released, state: NO_CONNECT_ATTEMPT_WAIT };
    case ConnectAttemptWaitStatus.WAITING:
      return {
        released,
        state: {
          attempt: response.attempt,
          request: resolveHeldRequest(response.useEventRequest, state, event),
          status: "waiting",
        },
      };
    case ConnectAttemptWaitStatus.YIELDED:
      return {
        released,
        state: {
          request: resolveHeldRequest(response.useEventRequest, state, event),
          status: "yielded",
        },
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected ConnectAttemptWaitStatus: ${String(response.status)}`,
      );
  }
}
