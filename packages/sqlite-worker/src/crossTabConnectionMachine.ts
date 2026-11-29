import { isDatabaseDeletedNotice, responseOutcome } from "./crossTabProtocol";
import {
  DATABASE_DELETED_MESSAGE,
  DATABASE_NOT_INITIALIZED_MESSAGE,
  DATABASE_TRANSACTION_REVOKED_MESSAGE,
} from "./types";

/**
 * Where one tab-local client's open database lives, as its coordinator sees it.
 *
 * The SQLite worker keeps a client's open database on that client's own
 * connection, so the database exists only in the owner worker that answered
 * the client's `init`. When ownership moves to another tab's worker, the
 * client's later statements reach a connection with no database, and the
 * worker answers every one with "Database has not been initialized." while the
 * host still believes it is ready. This machine lets the coordinator notice
 * that and retire the client instead.
 *
 * - `unbound`: no database is open for the client: before its `init`, or
 *   after another connection deliberately deleted it.
 * - `bound`: an `init` succeeded, and the owner worker that answered it holds
 *   the client's open database.
 * - `closing`: the client sent `close` or `delete`, so it is being retired.
 *   A missing database is the expected end of its last statements racing the
 *   teardown, and the client no longer needs an owner.
 * - `lost`: the client's database went away with the owner that held it
 *   (`ownerGone`), or the worker rolled back the client's transaction after it
 *   sat idle while another tab waited (`transactionRevoked`, with the worker's
 *   answer as `detail`). Terminal: the host must open a new client. The
 *   coordinator answers this one's requests itself, so they never reach an
 *   owner that did not open its database.
 *
 * A database another connection deleted is not lost: the worker tells every
 * other connection at once, and answers their later statements that it was
 * deleted. Either unbinds the client, so a later owner change does not turn a
 * deliberate delete (logout, destroying an identity) into a loss the host
 * would reopen behind the tab that made it.
 */
export type CrossTabConnectionState =
  | { readonly status: "unbound" }
  | { readonly status: "bound" }
  | { readonly status: "closing" }
  | { readonly status: "lost"; readonly reason: "ownerGone" }
  | { readonly status: "lost"; readonly reason: "requestTimedOut" }
  | {
      readonly status: "lost";
      readonly reason: "transactionRevoked";
      readonly detail: string;
    };

export type CrossTabConnectionEvent =
  // An `init` succeeded.
  | { readonly type: "opened" }
  // The client sent a `close` or `delete`.
  | { readonly type: "closeRequested" }
  // A worker answered that the client's connection has no open database.
  | { readonly type: "databaseMissing" }
  // A worker said another connection deleted the client's database.
  | { readonly type: "databaseDeleted" }
  // A worker said it rolled back the client's transaction and retired it.
  | { readonly type: "transactionRevoked"; readonly detail: string }
  // The owner worker that served this tab is gone: this tab took the owner
  // lock from it, or the owner worker crashed.
  | { readonly type: "ownerGone" }
  // A remote request on an open database timed out; the owner may have run it
  // or left a transaction open, so this client must not continue on that port.
  | { readonly type: "requestTimedOut" }
  // The owner retired this client's port after an expired request arrived late;
  // it will drop every later post from this clientId, so the client is lost
  // regardless of whether it was unbound, bound, or closing.
  | { readonly type: "ownerRetired" };

export const UNBOUND_CONNECTION: CrossTabConnectionState = {
  status: "unbound",
};
const BOUND_CONNECTION: CrossTabConnectionState = { status: "bound" };
const CLOSING_CONNECTION: CrossTabConnectionState = { status: "closing" };
const LOST_CONNECTION: CrossTabConnectionState = {
  status: "lost",
  reason: "ownerGone",
};
const TIMED_OUT_CONNECTION: CrossTabConnectionState = {
  status: "lost",
  reason: "requestTimedOut",
};

function transitionOpenConnection(
  state: CrossTabConnectionState,
  event: CrossTabConnectionEvent,
): CrossTabConnectionState {
  switch (event.type) {
    case "opened":
      return BOUND_CONNECTION;
    case "closeRequested":
      return CLOSING_CONNECTION;
    case "databaseDeleted":
      return UNBOUND_CONNECTION;
    case "databaseMissing":
    case "ownerGone":
      return state.status === "bound" ? LOST_CONNECTION : state;
    case "requestTimedOut":
      return state.status === "bound" ? TIMED_OUT_CONNECTION : state;
    case "ownerRetired":
      return TIMED_OUT_CONNECTION;
    case "transactionRevoked":
      return state.status === "bound"
        ? { status: "lost", reason: "transactionRevoked", detail: event.detail }
        : state;
  }
}

export function transitionCrossTabConnection(
  state: CrossTabConnectionState,
  event: CrossTabConnectionEvent,
): CrossTabConnectionState {
  switch (state.status) {
    case "lost":
      return state;
    case "closing":
      // Its requests to a vanished owner or retired port can never be answered;
      // fail them as lost so the teardown does not wait on them or retry them.
      if (event.type === "ownerGone") return LOST_CONNECTION;
      if (event.type === "ownerRetired") return TIMED_OUT_CONNECTION;
      return state;
    case "unbound":
    case "bound":
      return transitionOpenConnection(state, event);
  }
}

/** Whether the client still needs an owner to serve it. */
export function isOpenCrossTabConnection(
  state: CrossTabConnectionState,
): boolean {
  return state.status === "unbound" || state.status === "bound";
}

/** The event a request implies for the client sending it, if any. */
export function connectionEventForRequest(
  method: string | null,
): CrossTabConnectionEvent | null {
  return method === "close" || method === "delete"
    ? { type: "closeRequested" }
    : null;
}

/**
 * The event a worker message implies for the client: a response to its
 * `method` request, or an unprompted notice.
 */
export function connectionEventForResponse(
  method: string | null,
  response: unknown,
): CrossTabConnectionEvent | null {
  if (isDatabaseDeletedNotice(response)) {
    return { type: "databaseDeleted" };
  }

  const outcome = responseOutcome(response);
  if (!outcome) {
    return null;
  }

  if (outcome.ok) {
    return method === "init" ? { type: "opened" } : null;
  }

  if (outcome.message === DATABASE_DELETED_MESSAGE) {
    return { type: "databaseDeleted" };
  }
  if (outcome.message?.startsWith(DATABASE_TRANSACTION_REVOKED_MESSAGE)) {
    return { type: "transactionRevoked", detail: outcome.message };
  }
  return outcome.message === DATABASE_NOT_INITIALIZED_MESSAGE
    ? { type: "databaseMissing" }
    : null;
}
