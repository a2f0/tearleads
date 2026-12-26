import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  type EngineOpenIdentityEvent,
  type EngineOpenIdentityState,
  INITIAL_ENGINE_OPEN_IDENTITY_STATE,
  transitionEngineOpenIdentityState,
} from "./engineOpenIdentityMachine";

type IdentityKeysView = Pick<
  Tearleads["identity"],
  "encapsulationKeyPair" | "signingFingerprint" | "signingKeyPair"
>;

interface OpenIdentityTracker {
  nextRequestId: number;
  pendingOps: number;
  queue: Promise<void>;
  state: EngineOpenIdentityState;
}

const trackers = new WeakMap<EngineClient, OpenIdentityTracker>();

function dispatchEvent(
  tracker: OpenIdentityTracker,
  event: EngineOpenIdentityEvent,
): void {
  tracker.state = transitionEngineOpenIdentityState(tracker.state, event);
}

function trackerFor(client: EngineClient): OpenIdentityTracker {
  const existing = trackers.get(client);
  if (existing) {
    return existing;
  }
  const created: OpenIdentityTracker = {
    nextRequestId: 0,
    pendingOps: 0,
    queue: Promise.resolve(),
    state: INITIAL_ENGINE_OPEN_IDENTITY_STATE,
  };
  trackers.set(client, created);
  if (typeof client.onEngineRestart === "function") {
    client.onEngineRestart(() => {
      dispatchEvent(created, { type: "engineRestarted" });
    });
  }
  return created;
}

function enqueue<T>(
  tracker: OpenIdentityTracker,
  run: () => Promise<T>,
): Promise<T> {
  tracker.pendingOps += 1;
  const runTracked = async (): Promise<T> => {
    try {
      return await run();
    } finally {
      tracker.pendingOps -= 1;
    }
  };
  const next = tracker.queue.then(runTracked, runTracked);
  tracker.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function attemptOpenRootIdentity(
  client: EngineClient,
  tracker: OpenIdentityTracker,
  encapsulationKeyPair: NonNullable<IdentityKeysView["encapsulationKeyPair"]>,
  signingKeyPair: NonNullable<IdentityKeysView["signingKeyPair"]>,
  signingFingerprint: string,
): Promise<boolean> {
  tracker.nextRequestId += 1;
  const requestId = tracker.nextRequestId;
  dispatchEvent(tracker, {
    fingerprint: signingFingerprint,
    requestId,
    type: "startOpen",
  });
  try {
    const response = await client.dispatch({
      keyPairs: {
        encapsulationPublicKey: encapsulationKeyPair.publicKey,
        encapsulationSecretKey: encapsulationKeyPair.secretKey,
        signingPublicKey: signingKeyPair.signingPublicKey,
        signingSecretKey: signingKeyPair.signingPrivateKey,
      },
      method: "openIdentity",
    });
    if (response.kind !== "identityOpened") {
      throw new Error(
        `Unexpected openIdentity response kind: ${response.kind}`,
      );
    }
    if (response.result.signingFingerprint !== signingFingerprint) {
      await client.dispatch({ method: "closeIdentity" }).catch(() => {
        // Best-effort drop of mismatched key material; caller still fails closed.
      });
      throw new Error(
        "Opened engine root identity fingerprint does not match the active identity.",
      );
    }
    dispatchEvent(tracker, {
      fingerprint: signingFingerprint,
      requestId,
      type: "openSucceeded",
    });
    return (
      tracker.state.status === "open" &&
      tracker.state.fingerprint === signingFingerprint
    );
  } catch (error) {
    dispatchEvent(tracker, { requestId, type: "openFailed" });
    throw error;
  }
}

/**
 * Ensures the active engine instance holds the root key pairs for `identity`
 * via `EngineIdentityService/OpenIdentity` (once per open engine / restart).
 *
 * When `identity` holds no root secret keys (e.g. a device-backed identity),
 * closes any previously opened root identity on `client` and returns `null`.
 */
export async function ensureEngineRootIdentity(
  client: EngineClient,
  identity: IdentityKeysView,
): Promise<string | null> {
  const tracker = trackerFor(client);
  const { encapsulationKeyPair, signingFingerprint, signingKeyPair } = identity;
  if (!signingKeyPair || !encapsulationKeyPair || !signingFingerprint) {
    if (tracker.pendingOps === 0 && tracker.state.status === "closed") {
      return null;
    }
    await closeEngineRootIdentity(client);
    return null;
  }

  if (
    tracker.pendingOps === 0 &&
    tracker.state.status === "open" &&
    tracker.state.fingerprint === signingFingerprint
  ) {
    return signingFingerprint;
  }

  return enqueue(tracker, async () => {
    if (
      tracker.state.status === "open" &&
      tracker.state.fingerprint === signingFingerprint
    ) {
      return signingFingerprint;
    }
    // Retry once if the worker restarted while waiting in queue or in flight.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const opened = await attemptOpenRootIdentity(
        client,
        tracker,
        encapsulationKeyPair,
        signingKeyPair,
        signingFingerprint,
      );
      if (opened) {
        return signingFingerprint;
      }
    }
    throw new Error(
      "Engine restarted repeatedly while opening the root identity.",
    );
  });
}

/**
 * Zeroizes and drops any root key pairs held by the active engine instance.
 */
export async function closeEngineRootIdentity(
  client: EngineClient,
): Promise<void> {
  const tracker = trackerFor(client);
  await enqueue(tracker, async () => {
    tracker.nextRequestId += 1;
    const requestId = tracker.nextRequestId;
    dispatchEvent(tracker, { requestId, type: "startClose" });
    try {
      await client.dispatch({ method: "closeIdentity" });
      dispatchEvent(tracker, { requestId, type: "closeSucceeded" });
    } catch (error) {
      dispatchEvent(tracker, { requestId, type: "closeFailed" });
      throw error;
    }
  });
}

/**
 * Best-effort close of any potentially open root identity on `client` (skips
 * dispatching when the tracker is already idle in `"closed"`). Never throws;
 * a failed close leaves the tracker in `"unknown"` so the next
 * `ensureEngineRootIdentity` call retries closing it.
 */
export async function closeEngineRootIdentityIfOpen(
  client: EngineClient,
  onError?: (error: unknown) => void,
): Promise<void> {
  const tracker = trackers.get(client);
  if (!tracker) return;
  if (tracker.pendingOps === 0 && tracker.state.status === "closed") {
    return;
  }
  try {
    await closeEngineRootIdentity(client);
  } catch (error: unknown) {
    onError?.(error);
  }
}

// Keep in sync with `decode_register` and `decode_login` errors in
// `packages/core/crates/tearleads-engine-wasm/src/proto_remote_auth.rs`.
const STALE_OPEN_ROOT_IDENTITY_PATTERN =
  /open root identity (?:is required|does not match)/i;

/**
 * Moves a cached `"open"` tracker back to `"unknown"` when a shared leader
 * engine dropped or replaced its open root identity (for example, after
 * another tab closed or switched identities).
 */
function invalidateEngineRootIdentity(client: EngineClient): void {
  const tracker = trackers.get(client);
  if (tracker) {
    dispatchEvent(tracker, { type: "invalidate" });
  }
}

/**
 * Retries a workflow call once if the shared engine rejected it before any
 * network request because its held root identity was dropped or replaced by
 * another tab or client sharing the same engine.
 */
export async function retryOnceOnStaleEngineRootIdentity<T>(
  client: EngineClient,
  run: () => Promise<T>,
  mayRetry?: () => boolean,
): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    if (!STALE_OPEN_ROOT_IDENTITY_PATTERN.test(unknownErrorMessage(error))) {
      throw error;
    }
    invalidateEngineRootIdentity(client);
    if (mayRetry && !mayRetry()) {
      throw error;
    }
    return run();
  }
}
