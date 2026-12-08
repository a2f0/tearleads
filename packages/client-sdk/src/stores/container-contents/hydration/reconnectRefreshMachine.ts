import {
  ReconnectRefreshEventKind,
  ReconnectRefreshOutcome,
  ReconnectRefreshStatus,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../data/shared/rustClient";
import type { HydrationOutcome } from "../../../workflows/container-contents/remoteHydration";

interface RetryProgress {
  delayMs: number;
  refusals: number;
}

type ActiveCrawl = RetryProgress & {
  status: "crawling" | "backoff";
  crawl: object;
};
export type ReconnectRefreshState =
  | { status: "idle" | "deferred" | "disposed" }
  | (RetryProgress & { status: "pending" })
  | ActiveCrawl;

export type ReconnectOutcome = HydrationOutcome | "busy" | "unexpectedFailure";

type ReconnectRefreshEvent =
  | { type: "acknowledged" | "runtimeChanged" | "disposed" }
  | { type: "start"; crawl: object }
  | { type: "finish"; crawl: object; outcome: ReconnectOutcome }
  | { type: "retry"; crawl: object };

function toProtoStatus(state: ReconnectRefreshState): ReconnectRefreshStatus {
  switch (state.status) {
    case "idle":
      return ReconnectRefreshStatus.IDLE;
    case "deferred":
      return ReconnectRefreshStatus.DEFERRED;
    case "disposed":
      return ReconnectRefreshStatus.DISPOSED;
    case "pending":
      return ReconnectRefreshStatus.PENDING;
    case "crawling":
      return ReconnectRefreshStatus.CRAWLING;
    case "backoff":
      return ReconnectRefreshStatus.BACKOFF;
  }
}

function toProtoEvent(event: ReconnectRefreshEvent): ReconnectRefreshEventKind {
  switch (event.type) {
    case "acknowledged":
      return ReconnectRefreshEventKind.ACKNOWLEDGED;
    case "runtimeChanged":
      return ReconnectRefreshEventKind.RUNTIME_CHANGED;
    case "disposed":
      return ReconnectRefreshEventKind.DISPOSED;
    case "start":
      return ReconnectRefreshEventKind.START;
    case "finish":
      return ReconnectRefreshEventKind.FINISH;
    case "retry":
      return ReconnectRefreshEventKind.RETRY;
  }
}

function toProtoOutcome(outcome: ReconnectOutcome): ReconnectRefreshOutcome {
  switch (outcome) {
    case "complete":
      return ReconnectRefreshOutcome.COMPLETE;
    case "retry":
      return ReconnectRefreshOutcome.RETRY;
    case "refused":
      return ReconnectRefreshOutcome.REFUSED;
    case "busy":
      return ReconnectRefreshOutcome.BUSY;
    case "unexpectedFailure":
      return ReconnectRefreshOutcome.UNEXPECTED_FAILURE;
  }
}

function resolveCrawl(
  useEventCrawl: boolean,
  state: ReconnectRefreshState,
  event: ReconnectRefreshEvent,
): object {
  if (useEventCrawl && event.type === "start") return event.crawl;
  if (state.status === "crawling" || state.status === "backoff") {
    return state.crawl;
  }
  throw new Error("@tearleads/core transitioned to active crawl without token");
}

/** Only the current crawl or its own timer can consume outstanding work (`tearleads-client`). */
export function transitionReconnectRefresh(
  state: ReconnectRefreshState,
  event: ReconnectRefreshEvent,
): ReconnectRefreshState {
  const hasProgress =
    state.status === "pending" ||
    state.status === "crawling" ||
    state.status === "backoff";
  const sameCrawl =
    (state.status === "crawling" || state.status === "backoff") &&
    (event.type === "finish" || event.type === "retry") &&
    state.crawl === event.crawl;
  const response = getRustSubsystemsClient().transitionReconnectRefresh({
    delayMs: hasProgress ? state.delayMs : 0,
    eventKind: toProtoEvent(event),
    outcome:
      event.type === "finish"
        ? toProtoOutcome(event.outcome)
        : ReconnectRefreshOutcome.UNSPECIFIED,
    refusals: hasProgress ? state.refusals : 0,
    sameCrawl,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case ReconnectRefreshStatus.IDLE:
      return { status: "idle" };
    case ReconnectRefreshStatus.DEFERRED:
      return { status: "deferred" };
    case ReconnectRefreshStatus.DISPOSED:
      return { status: "disposed" };
    case ReconnectRefreshStatus.PENDING:
      return {
        delayMs: response.delayMs,
        refusals: response.refusals,
        status: "pending",
      };
    case ReconnectRefreshStatus.CRAWLING:
      return {
        crawl: resolveCrawl(response.useEventCrawl, state, event),
        delayMs: response.delayMs,
        refusals: response.refusals,
        status: "crawling",
      };
    case ReconnectRefreshStatus.BACKOFF:
      return {
        crawl: resolveCrawl(response.useEventCrawl, state, event),
        delayMs: response.delayMs,
        refusals: response.refusals,
        status: "backoff",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected ReconnectRefreshStatus: ${String(response.status)}`,
      );
  }
}
