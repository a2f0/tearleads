import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  ServerEventsConnectionEventKind,
  ServerEventsConnectionStatus,
} from "@tearleads/core";
import type {
  WsConnectFailureReason,
  WsDisconnectDetails,
} from "./serverEventsLog";

// The server events connection as an explicit state machine: one closed union
// of states and one pure transition backed by `tearleads-viewmodels`.
// serverEventsConnectionLoop runs the effects (ticket requests, sockets,
// timers) on entering and leaving states.
//
// Every connect attempt has a number. Events from an attempt carry it, and only
// the attempt the state is in may advance it, so a late ticket, socket event, or
// timer from an earlier attempt never moves a newer one.

export type ServerEventsConnectionState =
  | { readonly status: "idle" }
  | { readonly status: "requesting-ticket"; readonly attempt: number }
  | {
      readonly status: "opening";
      readonly attempt: number;
      readonly socket: WebSocket;
    }
  | {
      readonly status: "open";
      readonly attempt: number;
      readonly openedAtMs: number;
      readonly socket: WebSocket;
    }
  /** Waiting for the reconnect timer after `attempt` ended. */
  | { readonly status: "backoff"; readonly attempt: number }
  | { readonly status: "stopped" };

export type ServerEventsConnectionEvent =
  | { readonly type: "start" }
  /** The attempt ended before a socket was bound (no ticket, no socket). */
  | {
      readonly type: "attempt-failed";
      readonly attempt: number;
      readonly reason?: WsConnectFailureReason | undefined;
    }
  | {
      readonly type: "socket-bound";
      readonly attempt: number;
      readonly socket: WebSocket;
    }
  | {
      readonly type: "socket-opened";
      readonly attempt: number;
      readonly atMs: number;
    }
  /** The socket closed, errored, or its opening handshake timed out. */
  | {
      readonly type: "socket-closed";
      readonly attempt: number;
      readonly details?: WsDisconnectDetails | undefined;
    }
  /** The reconnect timer for `attempt` fired. */
  | { readonly type: "retry"; readonly attempt: number }
  | { readonly type: "stop" };

export const SERVER_EVENTS_IDLE: ServerEventsConnectionState = {
  status: "idle",
};

/** The socket of the state, when the state owns one. */
export function connectionSocket(
  state: ServerEventsConnectionState,
): WebSocket | null {
  return state.status === "opening" || state.status === "open"
    ? state.socket
    : null;
}

function toProtoStatus(
  state: ServerEventsConnectionState,
): ServerEventsConnectionStatus {
  switch (state.status) {
    case "idle":
      return ServerEventsConnectionStatus.IDLE;
    case "requesting-ticket":
      return ServerEventsConnectionStatus.REQUESTING_TICKET;
    case "opening":
      return ServerEventsConnectionStatus.OPENING;
    case "open":
      return ServerEventsConnectionStatus.OPEN;
    case "backoff":
      return ServerEventsConnectionStatus.BACKOFF;
    case "stopped":
      return ServerEventsConnectionStatus.STOPPED;
  }
}

function toProtoEvent(
  event: ServerEventsConnectionEvent,
): ServerEventsConnectionEventKind {
  switch (event.type) {
    case "start":
      return ServerEventsConnectionEventKind.START;
    case "attempt-failed":
      return ServerEventsConnectionEventKind.ATTEMPT_FAILED;
    case "socket-bound":
      return ServerEventsConnectionEventKind.SOCKET_BOUND;
    case "socket-opened":
      return ServerEventsConnectionEventKind.SOCKET_OPENED;
    case "socket-closed":
      return ServerEventsConnectionEventKind.SOCKET_CLOSED;
    case "retry":
      return ServerEventsConnectionEventKind.RETRY;
    case "stop":
      return ServerEventsConnectionEventKind.STOP;
    default:
      return assertNever(event);
  }
}

function decodeConnectionState(
  status: ServerEventsConnectionStatus,
  attempt: number,
  openedAtMs: number,
  socket: WebSocket | null,
): ServerEventsConnectionState {
  switch (status) {
    case ServerEventsConnectionStatus.IDLE:
      return SERVER_EVENTS_IDLE;
    case ServerEventsConnectionStatus.REQUESTING_TICKET:
      return { attempt, status: "requesting-ticket" };
    case ServerEventsConnectionStatus.OPENING:
      if (!socket) throw new Error("Missing WebSocket for opening state");
      return { attempt, socket, status: "opening" };
    case ServerEventsConnectionStatus.OPEN:
      if (!socket) throw new Error("Missing WebSocket for open state");
      return { attempt, openedAtMs, socket, status: "open" };
    case ServerEventsConnectionStatus.BACKOFF:
      return { attempt, status: "backoff" };
    case ServerEventsConnectionStatus.STOPPED:
      return { status: "stopped" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected ServerEventsConnectionStatus: ${String(status)}`,
      );
  }
}

/** Pure transition; returns the same reference for an ignored event. */
export function transitionServerEventsConnection(
  state: ServerEventsConnectionState,
  event: ServerEventsConnectionEvent,
): ServerEventsConnectionState {
  const response =
    getRustRuntimeViewModelClient().transitionServerEventsConnection({
      currentAttempt: "attempt" in state ? state.attempt : 0,
      currentOpenedAtMs: state.status === "open" ? state.openedAtMs : 0,
      eventAtMs: event.type === "socket-opened" ? event.atMs : 0,
      eventAttempt: "attempt" in event ? event.attempt : 0,
      eventKind: toProtoEvent(event),
      status: toProtoStatus(state),
    });
  if (!response.changed) return state;
  const socket =
    response.useEventSocket && event.type === "socket-bound"
      ? event.socket
      : connectionSocket(state);
  return decodeConnectionState(
    response.status,
    response.attempt,
    response.openedAtMs,
    socket,
  );
}

function assertNever(value: never): never {
  throw new Error(`Unhandled server events value: ${JSON.stringify(value)}`);
}
