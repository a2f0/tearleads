import {
  SyncLaneRequestEventKind,
  SyncLaneRequestStatus,
  SyncLaneRunEventKind,
  SyncLaneRunStatus,
} from "@tearleads/core";
import { getRustSyncClient } from "../shared/rustClient";

/**
 * A pump lane's lifecycle as two orthogonal machines backed by
 * `tearleads-client` (`ClientSyncService`). The run says who owns the lane's
 * callback; the request says whether another pass is owed.
 */

export type SyncLaneRun =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly token: object }
  // The watchdog stopped waiting, but the callback still owns the lane until
  // it settles, so the lane can never run concurrently with itself.
  | { readonly status: "abandoned"; readonly token: object }
  // A settled failure with a trailing request cools down before rerunning.
  | { readonly status: "backingOff"; readonly token: object };

export type SyncLaneRunEvent =
  | { readonly type: "start"; readonly token: object }
  | { readonly type: "settle"; readonly token: object }
  | { readonly type: "time-out"; readonly token: object }
  | { readonly type: "back-off"; readonly token: object }
  | { readonly type: "backoff-expire"; readonly token: object };

export type SyncLaneRequest =
  | { readonly status: "none" }
  | { readonly status: "queued" }
  | { readonly status: "delayed"; readonly notBeforeAtMs: number };

export type SyncLaneRequestEvent =
  | { readonly type: "request" }
  | { readonly type: "request-after"; readonly notBeforeAtMs: number }
  | { readonly type: "delay-elapse"; readonly notBeforeAtMs: number }
  // A run takes the request, dispose drops it, an upload row never has one.
  | { readonly type: "clear" };

export const IDLE_SYNC_LANE_RUN: SyncLaneRun = { status: "idle" };
export const NO_SYNC_LANE_REQUEST: SyncLaneRequest = { status: "none" };
const QUEUED_SYNC_LANE_REQUEST: SyncLaneRequest = { status: "queued" };

const STATE_TOKEN_ID = 1n;
const EVENT_TOKEN_ID = 2n;

function toProtoRunStatus(run: SyncLaneRun): SyncLaneRunStatus {
  switch (run.status) {
    case "idle":
      return SyncLaneRunStatus.IDLE;
    case "running":
      return SyncLaneRunStatus.RUNNING;
    case "abandoned":
      return SyncLaneRunStatus.ABANDONED;
    case "backingOff":
      return SyncLaneRunStatus.BACKING_OFF;
  }
}

function toProtoRunEvent(event: SyncLaneRunEvent): SyncLaneRunEventKind {
  switch (event.type) {
    case "start":
      return SyncLaneRunEventKind.START;
    case "settle":
      return SyncLaneRunEventKind.SETTLE;
    case "time-out":
      return SyncLaneRunEventKind.TIME_OUT;
    case "back-off":
      return SyncLaneRunEventKind.BACK_OFF;
    case "backoff-expire":
      return SyncLaneRunEventKind.BACKOFF_EXPIRE;
  }
}

export function transitionSyncLaneRun(
  run: SyncLaneRun,
  event: SyncLaneRunEvent,
): SyncLaneRun {
  const currentToken = run.status === "idle" ? null : run.token;
  const eventTokenId =
    currentToken !== null && currentToken === event.token
      ? STATE_TOKEN_ID
      : EVENT_TOKEN_ID;
  const response = getRustSyncClient().transitionSyncLaneRun({
    eventKind: toProtoRunEvent(event),
    eventTokenId,
    state: {
      status: toProtoRunStatus(run),
      tokenId: currentToken === null ? 0n : STATE_TOKEN_ID,
    },
  });
  const next = response.state;
  if (!next || next.status === SyncLaneRunStatus.IDLE) {
    return IDLE_SYNC_LANE_RUN;
  }
  const token =
    next.tokenId === STATE_TOKEN_ID && currentToken !== null
      ? currentToken
      : event.token;
  if (
    next.status === toProtoRunStatus(run) &&
    currentToken !== null &&
    token === currentToken
  ) {
    return run;
  }
  if (next.status === SyncLaneRunStatus.RUNNING) {
    return { status: "running", token };
  }
  if (next.status === SyncLaneRunStatus.ABANDONED) {
    return { status: "abandoned", token };
  }
  return { status: "backingOff", token };
}

function toProtoRequestStatus(req: SyncLaneRequest): SyncLaneRequestStatus {
  switch (req.status) {
    case "none":
      return SyncLaneRequestStatus.NONE;
    case "queued":
      return SyncLaneRequestStatus.QUEUED;
    case "delayed":
      return SyncLaneRequestStatus.DELAYED;
  }
}

function toProtoRequestEvent(event: SyncLaneRequestEvent): {
  readonly kind: SyncLaneRequestEventKind;
  readonly notBeforeAtMs: bigint;
} {
  switch (event.type) {
    case "request":
      return { kind: SyncLaneRequestEventKind.REQUEST, notBeforeAtMs: 0n };
    case "request-after":
      return {
        kind: SyncLaneRequestEventKind.REQUEST_AFTER,
        notBeforeAtMs: BigInt(Math.max(0, Math.trunc(event.notBeforeAtMs))),
      };
    case "delay-elapse":
      return {
        kind: SyncLaneRequestEventKind.DELAY_ELAPSE,
        notBeforeAtMs: BigInt(Math.max(0, Math.trunc(event.notBeforeAtMs))),
      };
    case "clear":
      return { kind: SyncLaneRequestEventKind.CLEAR, notBeforeAtMs: 0n };
  }
}

export function transitionSyncLaneRequest(
  request: SyncLaneRequest,
  event: SyncLaneRequestEvent,
): SyncLaneRequest {
  const protoEvent = toProtoRequestEvent(event);
  const response = getRustSyncClient().transitionSyncLaneRequest({
    eventKind: protoEvent.kind,
    notBeforeAtMs: protoEvent.notBeforeAtMs,
    state: {
      notBeforeAtMs:
        request.status === "delayed"
          ? BigInt(Math.max(0, Math.trunc(request.notBeforeAtMs)))
          : 0n,
      status: toProtoRequestStatus(request),
    },
  });
  const next = response.state;
  if (!next || next.status === SyncLaneRequestStatus.NONE) {
    return request.status === "none" ? request : NO_SYNC_LANE_REQUEST;
  }
  if (next.status === SyncLaneRequestStatus.QUEUED) {
    return request.status === "queued" ? request : QUEUED_SYNC_LANE_REQUEST;
  }
  const notBeforeAtMs = Number(next.notBeforeAtMs);
  if (request.status === "delayed" && request.notBeforeAtMs === notBeforeAtMs) {
    return request;
  }
  return { notBeforeAtMs, status: "delayed" };
}

/** A live callback (running or abandoned) still owns the lane. */
export function ownsLiveRun(run: SyncLaneRun): boolean {
  return run.status === "running" || run.status === "abandoned";
}

/** What snapshots report as `running`: a pump run or an upload session. */
export function isLaneRunning(lane: {
  readonly run: SyncLaneRun;
  readonly uploadSession: object | null;
}): boolean {
  return lane.run.status === "running" || lane.uploadSession !== null;
}

export function hasPendingRequest(request: SyncLaneRequest): boolean {
  return request.status !== "none";
}

export function isRequestDue(request: SyncLaneRequest, nowMs: number): boolean {
  return (
    request.status === "queued" ||
    (request.status === "delayed" && request.notBeforeAtMs <= nowMs)
  );
}
