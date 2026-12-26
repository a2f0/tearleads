import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";

type IdentityKeysView = Pick<
  Tearleads["identity"],
  "encapsulationKeyPair" | "signingFingerprint" | "signingKeyPair"
>;

interface OpenIdentityTracker {
  epoch: number;
  fingerprint: string | null;
  inFlight: {
    readonly epoch: number;
    readonly fingerprint: string;
    readonly promise: Promise<string>;
  } | null;
  queue: Promise<void>;
}

const trackers = new WeakMap<EngineClient, OpenIdentityTracker>();

function trackerFor(client: EngineClient): OpenIdentityTracker {
  const existing = trackers.get(client);
  if (existing) {
    return existing;
  }
  const created: OpenIdentityTracker = {
    epoch: 0,
    fingerprint: null,
    inFlight: null,
    queue: Promise.resolve(),
  };
  trackers.set(client, created);
  if (typeof client.onEngineRestart === "function") {
    client.onEngineRestart(() => {
      created.epoch += 1;
      created.fingerprint = null;
      created.inFlight = null;
    });
  }
  return created;
}

function enqueue<T>(
  tracker: OpenIdentityTracker,
  run: () => Promise<T>,
): Promise<T> {
  const next = tracker.queue.then(run, run);
  tracker.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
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
    if (tracker.fingerprint !== null || tracker.inFlight !== null) {
      await closeEngineRootIdentity(client);
    }
    return null;
  }

  if (tracker.fingerprint === signingFingerprint) {
    return signingFingerprint;
  }
  if (
    tracker.inFlight !== null &&
    tracker.inFlight.fingerprint === signingFingerprint &&
    tracker.inFlight.epoch === tracker.epoch
  ) {
    return tracker.inFlight.promise;
  }

  const startEpoch = tracker.epoch;
  const openPromise = enqueue(tracker, async () => {
    if (tracker.fingerprint === signingFingerprint) {
      return signingFingerprint;
    }
    // Retry once if the worker restarted while waiting in queue or in flight.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const attemptEpoch = tracker.epoch;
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
        throw new Error(
          "Opened engine root identity fingerprint does not match the active identity.",
        );
      }
      if (tracker.epoch === attemptEpoch) {
        tracker.fingerprint = signingFingerprint;
        return signingFingerprint;
      }
    }
    throw new Error(
      "Engine restarted repeatedly while opening the root identity.",
    );
  });

  const entry = {
    epoch: startEpoch,
    fingerprint: signingFingerprint,
    promise: openPromise,
  };
  tracker.inFlight = entry;
  try {
    return await openPromise;
  } finally {
    if (tracker.inFlight === entry) {
      tracker.inFlight = null;
    }
  }
}

/**
 * Zeroizes and drops any root key pairs held by the active engine instance.
 */
export async function closeEngineRootIdentity(
  client: EngineClient,
): Promise<void> {
  const tracker = trackerFor(client);
  await enqueue(tracker, async () => {
    tracker.epoch += 1;
    tracker.fingerprint = null;
    tracker.inFlight = null;
    await client.dispatch({ method: "closeIdentity" });
  });
}
