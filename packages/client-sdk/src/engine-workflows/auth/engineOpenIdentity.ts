import { toFingerprint } from "@tearleads/crypto";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  type EngineOpenIdentityEvent,
  type EngineOpenIdentityState,
  INITIAL_ENGINE_OPEN_IDENTITY_STATE,
  transitionEngineOpenIdentityState,
} from "./engineOpenIdentityMachine";

export type IdentityKeysView = Pick<
  Tearleads["identity"],
  "encapsulationKeyPair" | "signingFingerprint" | "signingKeyPair"
>;

export interface OpenRootIdentityBinding {
  readonly identity: IdentityKeysView;
  readonly isCurrent: () => boolean;
}

function sameOptionalBytes(
  a: Uint8Array | undefined,
  b: Uint8Array | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Whether `current` still holds the same root key pairs as `captured`.
 * Compares key material / fingerprints rather than wrapper object references,
 * so re-renders that clone key buffers for the same identity stay current while
 * switching to a device-backed identity or another root key returns `false`.
 */
export function isSameRootIdentityKeys(
  captured: IdentityKeysView | null,
  current: IdentityKeysView | null,
  capturedFallbackFp?: string | null,
  currentFallbackFp?: string | null,
): boolean {
  const capturedSigning = captured?.signingKeyPair?.signingPublicKey;
  const capturedEnc = captured?.encapsulationKeyPair?.publicKey;
  if (!capturedSigning && !capturedEnc) {
    return true;
  }
  const capturedFp = captured?.signingFingerprint ?? capturedFallbackFp ?? null;
  const currentFp = current?.signingFingerprint ?? currentFallbackFp ?? null;
  if (capturedFp && currentFp && capturedFp !== currentFp) {
    return false;
  }
  return (
    sameOptionalBytes(
      capturedSigning,
      current?.signingKeyPair?.signingPublicKey,
    ) &&
    sameOptionalBytes(capturedEnc, current?.encapsulationKeyPair?.publicKey)
  );
}

export function captureOpenRootIdentityBinding(
  tearleads: Tearleads,
): OpenRootIdentityBinding {
  const identity = tearleads.identity.snapshot ?? tearleads.identity;
  return {
    identity,
    isCurrent: () =>
      (tearleads.identity.snapshot ?? tearleads.identity) === identity,
  };
}

interface OpenIdentityTracker {
  nextRequestId: number;
  pendingOps: number;
  queue: Promise<void>;
  state: EngineOpenIdentityState;
}

const trackers = new WeakMap<EngineClient, OpenIdentityTracker>();
const derivedSigningFingerprints = new WeakMap<Uint8Array, string>();

/**
 * Returns the root signing key fingerprint when both root key pairs are held,
 * computing and caching it from `signingPublicKey` if the shell did not
 * pre-populate `signingFingerprint`.
 */
export async function resolveRootSigningFingerprint(
  identity: IdentityKeysView,
): Promise<string | null> {
  const { encapsulationKeyPair, signingFingerprint, signingKeyPair } = identity;
  if (!signingKeyPair || !encapsulationKeyPair) {
    return null;
  }
  if (signingFingerprint) {
    return signingFingerprint;
  }
  const cached = derivedSigningFingerprints.get(
    signingKeyPair.signingPublicKey,
  );
  if (cached) {
    return cached;
  }
  const computed = await toFingerprint(signingKeyPair.signingPublicKey);
  derivedSigningFingerprints.set(signingKeyPair.signingPublicKey, computed);
  return computed;
}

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
  isCurrent?: () => boolean,
): Promise<string | null> {
  if (isCurrent && !isCurrent()) {
    return null;
  }
  const tracker = trackerFor(client);
  const { encapsulationKeyPair, signingKeyPair } = identity;
  if (!signingKeyPair || !encapsulationKeyPair) {
    if (tracker.pendingOps === 0 && tracker.state.status === "closed") {
      return null;
    }
    await closeEngineRootIdentity(client);
    return null;
  }
  const signingFingerprint = await resolveRootSigningFingerprint(identity);
  if (!signingFingerprint || (isCurrent && !isCurrent())) {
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
    if (isCurrent && !isCurrent()) {
      return null;
    }
    if (
      tracker.state.status === "open" &&
      tracker.state.fingerprint === signingFingerprint
    ) {
      return signingFingerprint;
    }
    // Retry once if the worker restarted while waiting in queue or in flight.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isCurrent && !isCurrent()) {
        return null;
      }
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
 * Best-effort close of any potentially open root identity on `client`.
 * When `force` is omitted/false, skips dispatching if this client's tracker is
 * already idle in `"closed"`; pass `force: true` after recovery or pairing so
 * a second tab that never opened the identity still clears a shared leader
 * engine's root keys. Never throws; a failed close leaves the tracker in
 * `"unknown"` so the next `ensureEngineRootIdentity` call retries closing it.
 */
export async function closeEngineRootIdentityIfOpen(
  client: EngineClient,
  onError?: (error: unknown) => void,
  options?: { readonly force?: boolean },
): Promise<void> {
  if (!options?.force) {
    const tracker = trackers.get(client);
    if (!tracker) return;
    if (tracker.pendingOps === 0 && tracker.state.status === "closed") {
      return;
    }
  }
  try {
    await closeEngineRootIdentity(client);
  } catch (error: unknown) {
    onError?.(error);
  }
}

// Keep in sync with `resolve_open_root_identity`,
// `verify_root_matches_signing_public_key`, and `verify_root_matches_public_keys`
// in `packages/core/crates/tearleads-runtime/src/auth/proto_remote_auth_shared.rs`.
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

export interface OptionalEngineRootIdentityHooks {
  readonly beforeStart?: (() => Promise<void>) | undefined;
  readonly mayStart?: (() => boolean) | undefined;
}

/**
 * Runs a workflow that uses the open root identity when `usesRoot` is true:
 * checks `isCurrent()` before opening root keys, before starting the workflow,
 * and before retrying once if another client sharing the same engine dropped
 * or replaced the open root identity.
 */
export function runWithOptionalEngineRootIdentity<T>(
  client: EngineClient,
  identity: IdentityKeysView,
  usesRoot: boolean,
  isCurrent: () => boolean,
  run: (hooks: OptionalEngineRootIdentityHooks) => Promise<T>,
): Promise<T> {
  if (!usesRoot) return run({});
  return retryOnceOnStaleEngineRootIdentity(
    client,
    () =>
      run({
        beforeStart: async () => {
          if (!isCurrent()) return;
          await ensureEngineRootIdentity(client, identity, isCurrent);
        },
        mayStart: isCurrent,
      }),
    isCurrent,
  );
}

/**
 * Runs a direct engine command (such as `syncInstallCredentials`) that relies
 * on the open root identity when `usesRoot` is true: checks `isCurrent()`,
 * opens root keys before dispatching, and retries once if another client
 * sharing the same engine dropped or replaced the open root identity.
 */
export function runDirectWithOptionalEngineRootIdentity<T>(
  client: EngineClient,
  openRoot: OpenRootIdentityBinding | undefined,
  usesRoot: boolean,
  run: () => Promise<T>,
): Promise<T> {
  if (!usesRoot || !openRoot) return run();
  const { identity, isCurrent } = openRoot;
  return retryOnceOnStaleEngineRootIdentity(
    client,
    async () => {
      if (!isCurrent()) {
        throw new Error(
          "Identity changed before open root identity command started.",
        );
      }
      const opened = await ensureEngineRootIdentity(
        client,
        identity,
        isCurrent,
      );
      if (!isCurrent()) {
        throw new Error(
          "Identity changed before open root identity command started.",
        );
      }
      if (!opened) {
        throw new Error(
          "Open root identity keys are unavailable for engine command.",
        );
      }
      return run();
    },
    isCurrent,
  );
}
