import { describe, expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { EngineLostError } from "../../sqlite/engine-worker/engineLostError";
import {
  EngineRemoteWorkflowError,
  WorkflowNotStartedError,
} from "../engineRemoteWorkflowError";
import {
  DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS,
  INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
  isRetryableEnrollmentError,
  transitionEngineEnrollmentRetry,
} from "./engineEnrollmentRetryMachine";

describe("transitionEngineEnrollmentRetry", () => {
  test("retries boundedly through backoff attempts and parks in awaitingOnline", () => {
    expect(DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS).toEqual([
      5_000, 15_000, 30_000,
    ]);
    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 3,
        nextRequestId: 1,
        online: true,
        scopeKey: "scope-a",
        type: "schedule",
      },
    );
    expect(state).toEqual({
      attempt: 1,
      requestId: 1,
      scopeKey: "scope-a",
      status: "waiting",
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
        });
      }
    }
    expect(state).toEqual({
      scopeKey: "scope-a",
      status: "awaitingOnline",
    });
  });

  test("deduplicates concurrent schedules and ignores stale completions after scope change", () => {
    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 2,
        nextRequestId: 1,
        online: true,
        scopeKey: "scope-a",
        type: "schedule",
      },
    );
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
      type: "schedule",
    });
    expect(duplicate).toBe(state);

    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 2,
      nextRequestId: 3,
      online: true,
      scopeKey: "scope-b",
      type: "schedule",
    });
    expect(state).toEqual({
      attempt: 1,
      requestId: 3,
      scopeKey: "scope-b",
      status: "waiting",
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
    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 3,
        nextRequestId: 1,
        online: false,
        scopeKey: "scope-a",
        type: "schedule",
      },
    );
    expect(state).toEqual({ scopeKey: "scope-a", status: "awaitingOnline" });

    state = transitionEngineEnrollmentRetry(state, {
      maxAttempts: 3,
      nextRequestId: 2,
      scopeKey: "scope-a",
      type: "network_online",
    });
    expect(state).toEqual({
      attempt: 0,
      onlineRequested: false,
      requestId: 2,
      scopeKey: "scope-a",
      status: "retrying",
    });

    // Transient failure on the reconnect attempt starts the timed backoff curve at attempt 1.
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
    });

    // Dropping offline cancels the timer without burning an attempt.
    state = transitionEngineEnrollmentRetry(state, { type: "network_offline" });
    expect(state).toEqual({ scopeKey: "scope-a", status: "awaitingOnline" });
  });

  test("does nothing on network_online while idle and stays idle after non-retryable settlement", () => {
    expect(
      transitionEngineEnrollmentRetry(INITIAL_ENGINE_ENROLLMENT_RETRY_STATE, {
        maxAttempts: 3,
        nextRequestId: 1,
        scopeKey: "scope-a",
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
        type: "network_online",
      }),
    ).toBe(state);
  });

  test("records a reconnect during an in-flight retry and absorbs everything after dispose", () => {
    let state = transitionEngineEnrollmentRetry(
      INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
      {
        maxAttempts: 1,
        nextRequestId: 1,
        online: true,
        scopeKey: "scope-a",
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
      type: "network_online",
    });
    expect(state).toEqual({
      attempt: 1,
      onlineRequested: true,
      requestId: 1,
      scopeKey: "scope-a",
      status: "retrying",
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
    });

    state = transitionEngineEnrollmentRetry(state, { type: "dispose" });
    expect(state).toEqual({ status: "disposed" });
    expect(
      transitionEngineEnrollmentRetry(state, {
        maxAttempts: 3,
        nextRequestId: 4,
        online: true,
        scopeKey: "scope-a",
        type: "schedule",
      }),
    ).toBe(state);
  });
});

describe("isRetryableEnrollmentError", () => {
  test("accepts transient transport, 5xx, timeout, rate-limit, and device-state conflict errors", () => {
    const transient: unknown[] = [
      new EngineRemoteWorkflowError("upstream down", {
        operation: "enrollDevice",
        status: 503,
      }),
      new EngineRemoteWorkflowError("gateway", {
        operation: "enrollDevice",
        status: 502,
      }),
      new EngineRemoteWorkflowError("timeout", {
        operation: "enrollDevice",
        status: 408,
      }),
      new EngineRemoteWorkflowError("slow down", {
        operation: "enrollDevice",
        status: 429,
      }),
      new EngineRemoteWorkflowError("conflict", {
        errorCode: "user_device_state_conflict",
        operation: "enrollDevice",
        status: 409,
      }),
      new EngineRemoteWorkflowError("network request failed: offline", {
        operation: "enrollDevice",
      }),
      new EngineRemoteWorkflowError("storage busy: locked", {
        operation: "enrollDevice",
      }),
      new EngineRemoteWorkflowError("diverged", {
        errorCode: "replay_diverged",
        operation: "enrollDevice",
      }),
      new EngineRemoteWorkflowError("offline cancel", {
        errorCode: "logout_cancelled_outcome_unknown",
        operation: "enrollDevice",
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
      new EngineRemoteWorkflowError("removed", {
        errorCode: "device_removed",
        operation: "enrollDevice",
        status: 403,
      }),
      new EngineRemoteWorkflowError("suspended", {
        errorCode: "account_suspended",
        operation: "enrollDevice",
        status: 403,
      }),
      new EngineRemoteWorkflowError("bad request", {
        operation: "enrollDevice",
        status: 400,
      }),
      new EngineRemoteWorkflowError("unauthorized", {
        operation: "enrollDevice",
        status: 401,
      }),
      new EngineRemoteWorkflowError("forbidden", {
        operation: "enrollDevice",
        status: 403,
      }),
      new EngineRemoteWorkflowError("not found", {
        operation: "enrollDevice",
        status: 404,
      }),
      new EngineRemoteWorkflowError("other conflict", {
        errorCode: "duplicate_device",
        operation: "enrollDevice",
        status: 409,
      }),
      new EngineRemoteWorkflowError("unprocessable", {
        operation: "enrollDevice",
        status: 422,
      }),
      new EngineRemoteWorkflowError("keying verification refused (Rollback)", {
        operation: "enrollDevice",
      }),
      new EngineRemoteWorkflowError("protocol error: bad state", {
        operation: "enrollDevice",
      }),
      new EngineRemoteWorkflowError("crypto error: invalid key", {
        operation: "enrollDevice",
      }),
      new Error("unexpected invariant failure"),
    ];
    for (const error of permanent) {
      expect(isRetryableEnrollmentError(error)).toBe(false);
    }
  });
});
