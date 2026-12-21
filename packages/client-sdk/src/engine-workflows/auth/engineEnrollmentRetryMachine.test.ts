import { describe, expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { EngineLostError } from "../../sqlite/engine-worker/engineLostError";
import {
  EngineRemoteWorkflowError,
  WorkflowNotStartedError,
} from "../engineRemoteWorkflowError";
import type { DeferredEnrollmentTarget } from "./engineEnrollmentRetryBus";
import {
  DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS,
  INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
  isRetryableEnrollmentError,
  transitionEngineEnrollmentRetry,
} from "./engineEnrollmentRetryMachine";

function makeTarget(
  userId: string,
  serverHeadHash: string | null = "head-1",
  serverHeadVersion: number | null = 1,
): DeferredEnrollmentTarget {
  return {
    apiOrigin: "https://api.example.test",
    serverHeadHash,
    serverHeadVersion,
    signingFingerprint: `fp-${userId}`,
    userId,
  };
}

describe("transitionEngineEnrollmentRetry", () => {
  test("retries boundedly through backoff attempts and parks in awaitingOnline", () => {
    expect(DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS).toEqual([
      5_000, 15_000, 30_000,
    ]);
    const target = makeTarget("alice");
    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 3,
        nextRequestId: 1,
        online: true,
        scopeKey: "scope-a",
        target,
        type: "schedule",
      },
    );
    expect(state).toEqual({
      attempt: 1,
      requestId: 1,
      scopeKey: "scope-a",
      status: "waiting",
      target,
    });

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const requestId = attempt;
      state = transitionEngineEnrollmentRetry(state, {
        requestId,
        type: "timer_fired",
      });
      expect(state).toEqual({
        attempt,
        onlineRequested: false,
        requestId,
        scopeKey: "scope-a",
        status: "retrying",
        target,
      });
      state = transitionEngineEnrollmentRetry(state, {
        maxAttempts: 3,
        nextRequestId: attempt + 1,
        online: true,
        requestId,
        retryAgain: true,
        type: "retry_settled",
      });
      if (attempt < 3) {
        expect(state).toEqual({
          attempt: attempt + 1,
          requestId: attempt + 1,
          scopeKey: "scope-a",
          status: "waiting",
          target,
        });
      }
    }
    expect(state).toEqual({
      scopeKey: "scope-a",
      status: "awaitingOnline",
      target,
    });

    // Unrelated session/identity reconciles while parked must not restart backoff.
    expect(
      transitionEngineEnrollmentRetry(state, {
        maxAttempts: 3,
        nextRequestId: 99,
        online: true,
        scopeKey: "scope-a",
        target,
        type: "schedule",
      }),
    ).toBe(state);
    const newerTarget = makeTarget("alice", "head-2", 2);
    expect(
      transitionEngineEnrollmentRetry(state, {
        maxAttempts: 3,
        nextRequestId: 100,
        online: true,
        scopeKey: "scope-a",
        target: newerTarget,
        type: "schedule",
      }),
    ).toEqual({
      scopeKey: "scope-a",
      status: "awaitingOnline",
      target: newerTarget,
    });
    // An explicit new login failure (`restartParked: true`) restarts backoff.
    expect(
      transitionEngineEnrollmentRetry(state, {
        maxAttempts: 3,
        nextRequestId: 101,
        online: true,
        restartParked: true,
        scopeKey: "scope-a",
        target: newerTarget,
        type: "schedule",
      }),
    ).toEqual({
      attempt: 1,
      requestId: 101,
      scopeKey: "scope-a",
      status: "waiting",
      target: newerTarget,
    });
  });

  test("deduplicates concurrent schedules, updates newer heads, and ignores stale completions", () => {
    const targetA1 = makeTarget("alice", "head-1", 1);
    const targetA2 = makeTarget("alice", "head-2", 2);
    const targetB = makeTarget("bob", "head-9", 9);

    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 2,
        nextRequestId: 1,
        online: true,
        scopeKey: "scope-a",
        target: targetA1,
        type: "schedule",
      },
    );
    // Same head is a strict no-op; newer head updates target while keeping attempt/requestId.
    expect(
      transitionEngineEnrollmentRetry(state, {
        maxAttempts: 2,
        nextRequestId: 99,
        online: true,
        scopeKey: "scope-a",
        target: targetA1,
        type: "schedule",
      }),
    ).toBe(state);
    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 2,
      nextRequestId: 99,
      online: true,
      scopeKey: "scope-a",
      target: targetA2,
      type: "schedule",
    });
    expect(state).toEqual({
      attempt: 1,
      requestId: 1,
      scopeKey: "scope-a",
      status: "waiting",
      target: targetA2,
    });

    state = transitionEngineEnrollmentRetry(state, {
      requestId: 1,
      type: "timer_fired",
    });
    expect(state.status).toBe("retrying");

    const duplicate = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 2,
      nextRequestId: 2,
      online: true,
      scopeKey: "scope-a",
      target: targetA2,
      type: "schedule",
    });
    expect(duplicate).toBe(state);

    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 2,
      nextRequestId: 3,
      online: true,
      scopeKey: "scope-b",
      target: targetB,
      type: "schedule",
    });
    expect(state).toEqual({
      attempt: 1,
      requestId: 3,
      scopeKey: "scope-b",
      status: "waiting",
      target: targetB,
    });

    const afterLate = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 2,
      nextRequestId: 4,
      online: true,
      requestId: 1,
      retryAgain: true,
      type: "retry_settled",
    });
    expect(afterLate).toBe(state);
  });

  test("pauses timers while offline and retries immediately when connectivity returns", () => {
    const target = makeTarget("alice");
    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 3,
        nextRequestId: 1,
        online: false,
        scopeKey: "scope-a",
        target,
        type: "schedule",
      },
    );
    expect(state).toEqual({
      scopeKey: "scope-a",
      status: "awaitingOnline",
      target,
    });

    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 3,
      nextRequestId: 2,
      scopeKey: "scope-a",
      target,
      type: "network_online",
    });
    expect(state).toEqual({
      attempt: 0,
      onlineRequested: false,
      requestId: 2,
      scopeKey: "scope-a",
      status: "retrying",
      target,
    });

    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 3,
      nextRequestId: 3,
      online: true,
      requestId: 2,
      retryAgain: true,
      type: "retry_settled",
    });
    expect(state).toEqual({
      attempt: 1,
      requestId: 3,
      scopeKey: "scope-a",
      status: "waiting",
      target,
    });

    state = transitionEngineEnrollmentRetry(state, { type: "network_offline" });
    expect(state).toEqual({
      scopeKey: "scope-a",
      status: "awaitingOnline",
      target,
    });
  });

  test("does nothing on network_online while idle and stays idle after non-retryable settlement", () => {
    const target = makeTarget("alice");
    expect(
      transitionEngineEnrollmentRetry(INITIAL_ENGINE_ENROLLMENT_RETRY_STATE, {
        maxAttempts: 3,
        nextRequestId: 1,
        scopeKey: "scope-a",
        target,
        type: "network_online",
      }),
    ).toBe(INITIAL_ENGINE_ENROLLMENT_RETRY_STATE);

    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 3,
        nextRequestId: 1,
        online: true,
        scopeKey: "scope-a",
        target,
        type: "schedule",
      },
    );
    state = transitionEngineEnrollmentRetry(state, {
      requestId: 1,
      type: "timer_fired",
    });
    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 3,
      nextRequestId: 2,
      online: true,
      requestId: 1,
      retryAgain: false,
      type: "retry_settled",
    });
    expect(state).toEqual({ status: "idle" });

    expect(
      transitionEngineEnrollmentRetry(state, {
        maxAttempts: 3,
        nextRequestId: 3,
        scopeKey: "scope-a",
        target,
        type: "network_online",
      }),
    ).toBe(state);
  });

  test("records a reconnect during an in-flight retry and absorbs everything after dispose", () => {
    const target = makeTarget("alice");
    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 1,
        nextRequestId: 1,
        online: true,
        scopeKey: "scope-a",
        target,
        type: "schedule",
      },
    );
    state = transitionEngineEnrollmentRetry(state, {
      requestId: 1,
      type: "timer_fired",
    });
    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 1,
      nextRequestId: 2,
      scopeKey: "scope-a",
      target,
      type: "network_online",
    });
    expect(state).toEqual({
      attempt: 1,
      onlineRequested: true,
      requestId: 1,
      scopeKey: "scope-a",
      status: "retrying",
      target,
    });
    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 1,
      nextRequestId: 3,
      online: true,
      requestId: 1,
      retryAgain: true,
      type: "retry_settled",
    });
    expect(state).toEqual({
      attempt: 0,
      onlineRequested: false,
      requestId: 3,
      scopeKey: "scope-a",
      status: "retrying",
      target,
    });

    state = transitionEngineEnrollmentRetry(state, { type: "dispose" });
    expect(state).toEqual({ status: "disposed" });
    expect(
      transitionEngineEnrollmentRetry(state, {
        maxAttempts: 3,
        nextRequestId: 4,
        online: true,
        scopeKey: "scope-a",
        target,
        type: "schedule",
      }),
    ).toBe(state);
  });
});

function remoteEnrollError(
  message: string,
  details?: { readonly errorCode?: string; readonly status?: number },
): EngineRemoteWorkflowError {
  return new EngineRemoteWorkflowError(message, {
    operation: "enrollDevice",
    ...details,
  });
}

describe("isRetryableEnrollmentError", () => {
  test("accepts transient transport, 5xx, timeout, rate-limit, and device-state conflict errors", () => {
    const transient: unknown[] = [
      remoteEnrollError("upstream down", { status: 503 }),
      remoteEnrollError("gateway", { status: 502 }),
      remoteEnrollError("timeout", { status: 408 }),
      remoteEnrollError("slow down", { status: 429 }),
      remoteEnrollError("conflict", {
        errorCode: "user_device_state_conflict",
        status: 409,
      }),
      remoteEnrollError("network request failed: offline"),
      remoteEnrollError("storage busy: locked"),
      remoteEnrollError("diverged", { errorCode: "replay_diverged" }),
      remoteEnrollError("offline cancel", {
        errorCode: "logout_cancelled_outcome_unknown",
      }),
      new WorkflowNotStartedError("cancelled"),
      new EngineLostError("worker restarted"),
      new Error("sync_http_busy"),
    ];
    for (const error of transient) {
      expect(isRetryableEnrollmentError(error)).toBe(true);
    }
  });

  test("rejects permanent refusals, removed devices, and keying/protocol errors", () => {
    const permanent: unknown[] = [
      new KeyingVerificationError("rollback", "device chain rollback"),
      remoteEnrollError("removed", {
        errorCode: "device_removed",
        status: 403,
      }),
      remoteEnrollError("suspended", {
        errorCode: "account_suspended",
        status: 403,
      }),
      remoteEnrollError("bad request", { status: 400 }),
      remoteEnrollError("unauthorized", { status: 401 }),
      remoteEnrollError("forbidden", { status: 403 }),
      remoteEnrollError("not found", { status: 404 }),
      remoteEnrollError("other conflict", {
        errorCode: "duplicate_device",
        status: 409,
      }),
      remoteEnrollError("unprocessable", { status: 422 }),
      remoteEnrollError("keying verification refused (Rollback)"),
      remoteEnrollError("protocol error: bad state"),
      remoteEnrollError("crypto error: invalid key"),
      remoteEnrollError(
        "The server returned no device history for this account; refusing to start a new one.",
      ),
      new Error("unexpected invariant failure"),
    ];
    for (const error of permanent) {
      expect(isRetryableEnrollmentError(error)).toBe(false);
    }
  });
});
