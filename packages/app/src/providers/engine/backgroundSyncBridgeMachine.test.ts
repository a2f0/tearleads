import { describe, expect, test } from "bun:test";
import {
  INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
  MAX_PUBLISH_RETRY_ATTEMPTS,
  transitionBackgroundSyncBridgeState,
} from "./backgroundSyncBridgeMachine";

describe("transitionBackgroundSyncBridgeState", () => {
  test("clearing holds pending publishKey until clear-succeeded instead of cancelling the clear", () => {
    const clearing = transitionBackgroundSyncBridgeState(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { force: true, type: "request-clear" },
    );
    expect(clearing.state).toEqual({
      generation: 1,
      pendingPublishKey: null,
      retryAttempt: 0,
      status: "clearing",
    });
    expect(clearing.effects).toEqual([{ generation: 1, type: "clear" }]);

    // Requesting a publish while clearing MUST NOT bump generation or emit publish.
    const queued = transitionBackgroundSyncBridgeState(clearing.state, {
      publishKey: "pk-bob",
      type: "request-publish",
    });
    expect(queued.state).toEqual({
      generation: 1,
      pendingPublishKey: "pk-bob",
      retryAttempt: 0,
      status: "clearing",
    });
    expect(queued.effects).toEqual([]);

    // Once clear succeeds, the held publishKey immediately starts publishing.
    const publishing = transitionBackgroundSyncBridgeState(queued.state, {
      generation: 1,
      type: "clear-succeeded",
    });
    expect(publishing.state).toEqual({
      generation: 2,
      publishKey: "pk-bob",
      retryAttempt: 0,
      status: "publishing",
    });
    expect(publishing.effects).toEqual([
      { generation: 2, publishKey: "pk-bob", type: "publish" },
    ]);
  });

  test("clear-failed holds pending publishKey across retries and publishes only after clear succeeds", () => {
    const clearing = transitionBackgroundSyncBridgeState(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { force: true, type: "request-clear" },
    );
    const failed = transitionBackgroundSyncBridgeState(clearing.state, {
      baseRetryDelayMs: 500,
      generation: 1,
      type: "clear-failed",
    });
    expect(failed.state).toEqual({
      generation: 1,
      pendingPublishKey: null,
      retryAttempt: 1,
      status: "clear-failed",
    });
    expect(failed.effects).toEqual([
      { delayMs: 500, generation: 1, type: "schedule-clear-retry" },
    ]);

    // Publish requested during clear-failed MUST NOT cancel the clear retry.
    const queued = transitionBackgroundSyncBridgeState(failed.state, {
      publishKey: "pk-bob",
      type: "request-publish",
    });
    expect(queued.state).toEqual({
      generation: 1,
      pendingPublishKey: "pk-bob",
      retryAttempt: 1,
      status: "clear-failed",
    });
    expect(queued.effects).toEqual([]);

    // Retry fires while preserving pendingPublishKey.
    const retrying = transitionBackgroundSyncBridgeState(queued.state, {
      generation: 1,
      type: "clear-retry-due",
    });
    expect(retrying.state).toEqual({
      generation: 2,
      pendingPublishKey: "pk-bob",
      retryAttempt: 1,
      status: "clearing",
    });
    expect(retrying.effects).toEqual([{ generation: 2, type: "clear" }]);

    const publishing = transitionBackgroundSyncBridgeState(retrying.state, {
      generation: 2,
      type: "clear-succeeded",
    });
    expect(publishing.state).toEqual({
      generation: 3,
      publishKey: "pk-bob",
      retryAttempt: 0,
      status: "publishing",
    });
    expect(publishing.effects).toEqual([
      { generation: 3, publishKey: "pk-bob", type: "publish" },
    ]);
  });

  test("subsequent request-clear or cancel-pending-publish drops a queued publish while keeping the clear running", () => {
    const clearing = transitionBackgroundSyncBridgeState(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { force: true, type: "request-clear" },
    );
    const queued = transitionBackgroundSyncBridgeState(clearing.state, {
      publishKey: "pk-bob",
      type: "request-publish",
    });
    const dropped = transitionBackgroundSyncBridgeState(queued.state, {
      force: false,
      type: "request-clear",
    });
    expect(dropped.state).toEqual({
      generation: 1,
      pendingPublishKey: null,
      retryAttempt: 0,
      status: "clearing",
    });
    expect(dropped.effects).toEqual([]);

    const cleared = transitionBackgroundSyncBridgeState(dropped.state, {
      generation: 1,
      type: "clear-succeeded",
    });
    expect(cleared.state).toEqual({ generation: 1, status: "cleared" });
    expect(cleared.effects).toEqual([]);
  });

  test("publish-failed schedules bounded retries with exponential backoff and stops in idle once exhausted", () => {
    let transition = transitionBackgroundSyncBridgeState(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { publishKey: "pk-alice", type: "request-publish" },
    );
    const delays: number[] = [];
    for (let attempt = 0; attempt < MAX_PUBLISH_RETRY_ATTEMPTS; attempt += 1) {
      transition = transitionBackgroundSyncBridgeState(transition.state, {
        baseRetryDelayMs: 1_000,
        generation: transition.state.generation,
        type: "publish-failed",
      });
      expect(transition.state.status).toBe("publish-failed");
      expect(transition.effects[0]?.type).toBe("schedule-publish-retry");
      if (transition.effects[0]?.type === "schedule-publish-retry") {
        delays.push(transition.effects[0].delayMs);
      }
      transition = transitionBackgroundSyncBridgeState(transition.state, {
        generation: transition.state.generation,
        type: "publish-retry-due",
      });
      expect(transition.state.status).toBe("publishing");
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);

    // Final failure past the retry budget stops in idle with no further timer.
    const exhausted = transitionBackgroundSyncBridgeState(transition.state, {
      baseRetryDelayMs: 1_000,
      generation: transition.state.generation,
      type: "publish-failed",
    });
    expect(exhausted.state).toEqual({
      generation: transition.state.generation,
      status: "idle",
    });
    expect(exhausted.effects).toEqual([]);
  });
});
