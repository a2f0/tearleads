import { expect, test } from "bun:test";
import {
  INITIAL_ENGINE_LIVE_SYNC_STATE,
  isLiveSyncRetryPending,
  transitionEngineLiveSyncState,
} from "./engineLiveSyncMachine";
import type {
  EngineLiveSyncEvent,
  EngineLiveSyncTarget,
} from "./engineLiveSyncTypes";

const PHONE: EngineLiveSyncTarget = {
  apiOrigin: "https://api.example.com",
  appKind: "main",
  authToken: "token-a",
  credentialsFingerprint: "keys-a",
  deviceId: "phone",
  online: true,
  organizationId: "org-1",
  suspended: false,
  userId: "alice",
};
const OTHER_KEYS = { ...PHONE, credentialsFingerprint: "keys-b" };
const NO_KEYS = { ...PHONE, credentialsFingerprint: null };

/** Live sync that runs and has sent the keys of `PHONE`. */
function follow() {
  let state = INITIAL_ENGINE_LIVE_SYNC_STATE;
  const send = (event: EngineLiveSyncEvent) => {
    const next = transitionEngineLiveSyncState(state, event);
    state = next.state;
    return next.effects.map((effect) => effect.type);
  };
  send({ target: PHONE, type: "inputs-changed" });
  const { generation } = state;
  send({ generation, online: true, type: "start-succeeded" });
  const fail = (credentialsFingerprint = "keys-a", isDeviceRemoved = false) => {
    const next = transitionEngineLiveSyncState(state, {
      baseRetryDelayMs: 10,
      credentialsFingerprint,
      generation,
      isDeviceRemoved,
      type: "credentials-install-failed",
    });
    state = next.state;
    return next.effects;
  };
  return {
    fail,
    isPending: () => isLiveSyncRetryPending(state),
    retry: (
      target: EngineLiveSyncTarget | null,
      credentialsFingerprint = "keys-a",
    ) =>
      send({
        credentialsFingerprint,
        generation,
        target,
        type: "credentials-retry-due",
      }),
    want: (target: EngineLiveSyncTarget | null) =>
      send({ target, type: "inputs-changed" }),
  };
}

test("keys that the engine could not take are sent again, later each time", () => {
  const sync = follow();
  for (const delayMs of [10, 20, 40]) {
    expect(sync.fail()).toMatchObject([
      { delayMs, type: "schedule-credentials-retry" },
    ]);
    expect(sync.isPending()).toBe(true);
    expect(sync.retry(PHONE)).toEqual(["install-credentials"]);
    expect(sync.isPending()).toBe(false);
  }
});

test("keys of a removed device are reported and not sent again", () => {
  const sync = follow();
  expect(sync.fail("keys-a", true)).toMatchObject([
    { type: "report-device-removed" },
  ]);
  expect(sync.isPending()).toBe(false);
  expect(sync.want(PHONE)).toEqual([]);
  expect(sync.retry(PHONE)).toEqual([]);
  expect(sync.want(OTHER_KEYS)).toEqual(["install-credentials"]);
});

test("keys that are gone when their retry is due are sent once they are back", () => {
  const sync = follow();
  sync.fail();
  expect(sync.want(NO_KEYS)).toEqual([]);
  expect(sync.retry(NO_KEYS)).toEqual([]);
  expect(sync.isPending()).toBe(false);
  expect(sync.want(PHONE)).toEqual(["install-credentials"]);
});

test("a failure or a retry of keys that were replaced changes nothing", () => {
  const sync = follow();
  sync.fail();
  expect(sync.want(OTHER_KEYS)).toEqual(["install-credentials"]);
  expect(sync.isPending()).toBe(false);
  expect(sync.fail("keys-a")).toEqual([]);
  expect(sync.retry(OTHER_KEYS, "keys-a")).toEqual([]);

  // The timer of the first keys must not shorten the wait of the second.
  sync.fail("keys-b");
  expect(sync.retry(OTHER_KEYS, "keys-a")).toEqual([]);
  expect(sync.isPending()).toBe(true);
  expect(sync.retry(OTHER_KEYS, "keys-b")).toEqual(["install-credentials"]);
});

test("enabling or rotating transparencyTrustManifestJson restarts live sync", () => {
  const sync = follow();
  const withManifest: EngineLiveSyncTarget = {
    ...PHONE,
    transparencyTrustManifestJson: '{"version":1,"tier":"staging"}',
  };
  expect(sync.want(withManifest)).toEqual(["start"]);
});
