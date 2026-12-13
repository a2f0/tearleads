import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import type { EngineClient } from "@tearleads/client-sdk";
import { RootBootstrapEventKind, RootBootstrapStatus } from "@tearleads/core";
import type { useDatabase } from "../db/DatabaseProvider";
import type { useTearleads } from "../sdk/TearleadsProvider";

/** The inputs one root container bootstrap ran for. */
export interface RootBootstrapAttempt {
  readonly signIn: () => boolean;
  readonly scope: ReturnType<typeof useTearleads>["domainScope"];
  readonly dbClient: ReturnType<typeof useDatabase>["client"] | EngineClient;
  readonly signingFingerprint: string;
}

/**
 * The crypto session's root container bootstrap, backed by `tearleads-viewmodels`.
 *
 * `running` is wanted while the provider still needs a root container for its
 * attempt; it stops being wanted once a root container exists, the database
 * or signing key goes away, or the provider unmounts. A run the SQLite worker
 * kept refusing behind another tab's transaction waits in `waitingBusy`, then
 * runs again, since nothing the provider watches changes when that
 * transaction ends (#3360). `settled` keeps a finished attempt so the same
 * inputs never bootstrap twice.
 */
export type RootBootstrap =
  | { readonly status: "idle" }
  | {
      readonly status: "running";
      readonly attempt: RootBootstrapAttempt;
      readonly wanted: boolean;
    }
  | { readonly status: "waitingBusy"; readonly attempt: RootBootstrapAttempt }
  | { readonly status: "settled"; readonly attempt: RootBootstrapAttempt };

export type RootBootstrapEvent =
  /** The provider needs a root container for new inputs. */
  | { readonly type: "start"; readonly attempt: RootBootstrapAttempt }
  /** The provider still needs a root container for these inputs. */
  | { readonly type: "wanted"; readonly attempt: RootBootstrapAttempt }
  /** A root container exists, the database went away, or the provider unmounted. */
  | { readonly type: "lapse" }
  /** The signing key went away: the session starts over. */
  | { readonly type: "reset" }
  | { readonly type: "settled"; readonly attempt: RootBootstrapAttempt }
  | { readonly type: "busy"; readonly attempt: RootBootstrapAttempt }
  | { readonly type: "failed"; readonly attempt: RootBootstrapAttempt }
  | { readonly type: "busyPauseEnded"; readonly attempt: RootBootstrapAttempt };

const IDLE: RootBootstrap = { status: "idle" };

/** The attempt the bootstrap holds, if any. */
export function rootBootstrapAttempt(
  state: RootBootstrap,
): RootBootstrapAttempt | null {
  return state.status === "idle" ? null : state.attempt;
}

function toProtoStatus(state: RootBootstrap): RootBootstrapStatus {
  switch (state.status) {
    case "idle":
      return RootBootstrapStatus.IDLE;
    case "running":
      return RootBootstrapStatus.RUNNING;
    case "waitingBusy":
      return RootBootstrapStatus.WAITING_BUSY;
    case "settled":
      return RootBootstrapStatus.SETTLED;
  }
}

function toProtoEvent(event: RootBootstrapEvent): RootBootstrapEventKind {
  switch (event.type) {
    case "start":
      return RootBootstrapEventKind.START;
    case "wanted":
      return RootBootstrapEventKind.WANTED;
    case "lapse":
      return RootBootstrapEventKind.LAPSE;
    case "reset":
      return RootBootstrapEventKind.RESET;
    case "settled":
      return RootBootstrapEventKind.SETTLED;
    case "busy":
      return RootBootstrapEventKind.BUSY;
    case "failed":
      return RootBootstrapEventKind.FAILED;
    case "busyPauseEnded":
      return RootBootstrapEventKind.BUSY_PAUSE_ENDED;
  }
}

function eventAttempt(event: RootBootstrapEvent): RootBootstrapAttempt | null {
  return event.type === "lapse" || event.type === "reset"
    ? null
    : event.attempt;
}

function decodeRootBootstrap(
  status: RootBootstrapStatus,
  wanted: boolean,
  attempt: RootBootstrapAttempt | null,
): RootBootstrap {
  switch (status) {
    case RootBootstrapStatus.IDLE:
      return IDLE;
    case RootBootstrapStatus.RUNNING:
      if (!attempt) throw new Error("Missing RootBootstrapAttempt for running");
      return { attempt, status: "running", wanted };
    case RootBootstrapStatus.WAITING_BUSY:
      if (!attempt) {
        throw new Error("Missing RootBootstrapAttempt for waitingBusy");
      }
      return { attempt, status: "waitingBusy" };
    case RootBootstrapStatus.SETTLED:
      if (!attempt) throw new Error("Missing RootBootstrapAttempt for settled");
      return { attempt, status: "settled" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected RootBootstrapStatus: ${String(status)}`,
      );
  }
}

export function transitionRootBootstrap(
  state: RootBootstrap,
  event: RootBootstrapEvent,
): RootBootstrap {
  const currentAttempt = rootBootstrapAttempt(state);
  const incomingAttempt = eventAttempt(event);
  const response = getRustRuntimeViewModelClient().transitionRootBootstrap({
    eventKind: toProtoEvent(event),
    sameAttempt:
      currentAttempt !== null &&
      incomingAttempt !== null &&
      currentAttempt === incomingAttempt,
    status: toProtoStatus(state),
    wanted: state.status === "running" ? state.wanted : false,
  });
  if (!response.changed) return state;
  const nextAttempt = response.useEventAttempt
    ? incomingAttempt
    : currentAttempt;
  return decodeRootBootstrap(response.status, response.wanted, nextAttempt);
}
