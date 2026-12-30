import { describe, expect, test } from "bun:test";
import { assembleReadyProfileInputs } from "./backgroundSyncBridgeEffects";
import {
  type BackgroundSyncBridgeEffect,
  type BackgroundSyncBridgeEvent,
  type BackgroundSyncBridgeState,
  INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
  MAX_PUBLISH_RETRY_ATTEMPTS,
  transitionBackgroundSyncBridgeState,
} from "./backgroundSyncBridgeMachine";

function expectStep(
  state: BackgroundSyncBridgeState,
  event: BackgroundSyncBridgeEvent,
  expectedState: BackgroundSyncBridgeState,
  expectedEffects: ReadonlyArray<BackgroundSyncBridgeEffect> = [],
): BackgroundSyncBridgeState {
  const result = transitionBackgroundSyncBridgeState(state, event);
  expect(result.state).toEqual(expectedState);
  expect(result.effects).toEqual([...expectedEffects]);
  return result.state;
}

function expectClearPromotesToPublish(
  state: BackgroundSyncBridgeState,
  clearGen: number,
  publishKey: string,
): BackgroundSyncBridgeState {
  const nextGen = clearGen + 1;
  return expectStep(
    state,
    { generation: clearGen, type: "clear-succeeded" },
    { generation: nextGen, publishKey, retryAttempt: 0, status: "publishing" },
    [{ generation: nextGen, publishKey, type: "publish" }],
  );
}

describe("transitionBackgroundSyncBridgeState", () => {
  test("clearing holds pending publishKey until clear-succeeded instead of cancelling the clear", () => {
    const clearing = expectStep(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { force: true, type: "request-clear" },
      {
        generation: 1,
        pendingPublishKey: null,
        retryAttempt: 0,
        status: "clearing",
      },
      [{ generation: 1, type: "clear" }],
    );

    const queued = expectStep(
      clearing,
      { publishKey: "pk-bob", type: "request-publish" },
      {
        generation: 1,
        pendingPublishKey: "pk-bob",
        retryAttempt: 0,
        status: "clearing",
      },
    );

    expectClearPromotesToPublish(queued, 1, "pk-bob");
  });

  test("clear-failed holds pending publishKey across retries and publishes only after clear succeeds", () => {
    const clearing = transitionBackgroundSyncBridgeState(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { force: true, type: "request-clear" },
    ).state;

    const failed = expectStep(
      clearing,
      { baseRetryDelayMs: 500, generation: 1, type: "clear-failed" },
      {
        generation: 1,
        pendingPublishKey: null,
        retryAttempt: 1,
        status: "clear-failed",
      },
      [{ delayMs: 500, generation: 1, type: "schedule-clear-retry" }],
    );

    const queued = expectStep(
      failed,
      { publishKey: "pk-bob", type: "request-publish" },
      {
        generation: 1,
        pendingPublishKey: "pk-bob",
        retryAttempt: 1,
        status: "clear-failed",
      },
    );

    const retrying = expectStep(
      queued,
      { generation: 1, type: "clear-retry-due" },
      {
        generation: 2,
        pendingPublishKey: "pk-bob",
        retryAttempt: 1,
        status: "clearing",
      },
      [{ generation: 2, type: "clear" }],
    );

    expectClearPromotesToPublish(retrying, 2, "pk-bob");
  });

  test("subsequent request-clear drops a queued publish while keeping the clear running", () => {
    const clearing = transitionBackgroundSyncBridgeState(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { force: true, type: "request-clear" },
    ).state;
    const queued = transitionBackgroundSyncBridgeState(clearing, {
      publishKey: "pk-bob",
      type: "request-publish",
    }).state;

    const dropped = expectStep(
      queued,
      { force: false, type: "request-clear" },
      {
        generation: 1,
        pendingPublishKey: null,
        retryAttempt: 0,
        status: "clearing",
      },
    );

    expectStep(
      dropped,
      { generation: 1, type: "clear-succeeded" },
      { generation: 1, status: "cleared" },
    );
  });

  test("publish-failed schedules bounded retries, lands in publish-exhausted, and retries on host-resumed", () => {
    let state = transitionBackgroundSyncBridgeState(
      INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
      { publishKey: "pk-alice", type: "request-publish" },
    ).state;
    const delays: number[] = [];
    for (let attempt = 0; attempt < MAX_PUBLISH_RETRY_ATTEMPTS; attempt += 1) {
      const failed = transitionBackgroundSyncBridgeState(state, {
        baseRetryDelayMs: 1_000,
        generation: state.generation,
        type: "publish-failed",
      });
      expect(failed.state.status).toBe("publish-failed");
      const first = failed.effects[0];
      expect(first?.type).toBe("schedule-publish-retry");
      if (first?.type === "schedule-publish-retry") {
        delays.push(first.delayMs);
      }
      state = transitionBackgroundSyncBridgeState(failed.state, {
        generation: failed.state.generation,
        type: "publish-retry-due",
      }).state;
      expect(state.status).toBe("publishing");
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);

    const exhausted = expectStep(
      state,
      {
        baseRetryDelayMs: 1_000,
        generation: state.generation,
        type: "publish-failed",
      },
      {
        generation: state.generation,
        publishKey: "pk-alice",
        status: "publish-exhausted",
      },
    );

    expectStep(
      exhausted,
      { publishKey: "pk-alice", type: "request-publish" },
      exhausted,
    );

    expectStep(
      exhausted,
      { type: "host-resumed" },
      {
        generation: exhausted.generation + 1,
        publishKey: "pk-alice",
        retryAttempt: 0,
        status: "publishing",
      },
      [
        {
          generation: exhausted.generation + 1,
          publishKey: "pk-alice",
          type: "publish",
        },
      ],
    );
  });

  test("assembleReadyProfileInputs includes transparencyTrustManifestJson in publishKey and output", () => {
    const base = {
      apiOrigin: "https://api.example.test",
      authToken: "jwt-1",
      createLocalKeyring: (() => ({})) as never,
      credentialsFingerprint: "creds-fp",
      deviceId: "dev-1",
      enabled: true,
      encryptionKeys: [],
      enrollmentLoaded: true,
      isAuthenticated: true,
      localIdentityNamespace: null,
      organizationId: "org-1",
      persistence: "opfs-sahpool" as const,
      runtimeReady: true,
      signer: {
        deviceId: "dev-1",
        keyTag: "key-1",
        mode: "enrolled" as const,
      },
      signingFingerprint: "fp-alice",
      syncEnabled: true,
      userId: "user-1",
    };
    const withoutManifest = assembleReadyProfileInputs(base);
    const withV1 = assembleReadyProfileInputs({
      ...base,
      transparencyTrustManifestJson: '{"version":1,"tier":"staging"}',
    });
    const withV2 = assembleReadyProfileInputs({
      ...base,
      transparencyTrustManifestJson: '{"version":1,"tier":"production"}',
    });
    expect(withoutManifest?.transparencyTrustManifestJson).toBeUndefined();
    expect(withV1?.transparencyTrustManifestJson).toBe(
      '{"version":1,"tier":"staging"}',
    );
    expect(withoutManifest?.publishKey).not.toBe(withV1?.publishKey);
    expect(withV1?.publishKey).not.toBe(withV2?.publishKey);
  });
});
