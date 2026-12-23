import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import type {
  EngineHostContextValue,
  EngineHostSnapshot,
} from "./EngineProvider";

const LOGOUT_ENGINE_READY_WAIT_MS = 5_000;

/**
 * Resolves the ready `EngineClient` only when it belongs to
 * `expectedSigningFingerprint` and (when driven by `AppRuntimeLifecycleProvider`)
 * the runtime lifecycle has completed schema migration (`status === "ready"`),
 * preventing consumers from querying an unmigrated database or firing scope
 * resets when `dbStatus`/`dbId` flip from `"idle"` to `"ready"`.
 */
export function resolveReadyEngineClientForIdentity(
  snapshot: EngineHostSnapshot | null | undefined,
  expectedSigningFingerprint?: string | null,
): EngineClient | null {
  if (snapshot?.engineState.status !== "ready") {
    return null;
  }
  if (snapshot.lifecycle.hasLifecycleOwner) {
    if (snapshot.lifecycle.runtimeState?.status !== "ready") {
      return null;
    }
    if (expectedSigningFingerprint !== undefined) {
      if (expectedSigningFingerprint === null) {
        return null;
      }
      const expectedDbName = sqliteDbNameForSigningFingerprint(
        expectedSigningFingerprint,
      );
      if (
        snapshot.engineState.target?.dbName !== expectedDbName ||
        snapshot.lifecycle.activeDbName !== expectedDbName
      ) {
        return null;
      }
    }
  }
  return snapshot.engineState.client;
}

/**
 * Whether the engine of the active identity is still to come, so that a read
 * which needs it should wait. Not so once it is ready or has failed.
 */
export function isEngineOpeningForIdentity(
  snapshot: EngineHostSnapshot,
  signingFingerprint: string,
): boolean {
  return (
    snapshot.engineState.status !== "error" &&
    snapshot.lifecycle.runtimeState?.status !== "error" &&
    resolveReadyEngineClientForIdentity(snapshot, signingFingerprint) === null
  );
}

/**
 * Resolves the ready `EngineClient` for logout, waiting briefly if the local
 * Rust engine database is still opening after a fresh page load so paired-device
 * self-revocation does not fall back prematurely to plain `POST /auth/logout`.
 */
export async function waitForEngineClientForLogout(input: {
  readonly engineClient: EngineClient | null;
  readonly engineHost: Pick<EngineHostContextValue, "getHostSnapshot"> | null;
  readonly ensureIdentityReady: (signingFingerprint: string) => Promise<void>;
  readonly tearleads: Tearleads;
  readonly waitMs?: number | undefined;
}): Promise<EngineClient | null> {
  if (input.engineClient) return input.engineClient;
  const { engineHost, tearleads } = input;
  const fingerprint = tearleads.identity.signingFingerprint;
  if (!engineHost || !fingerprint) return null;
  const alreadyReady = resolveReadyEngineClientForIdentity(
    engineHost.getHostSnapshot(),
    fingerprint,
  );
  if (alreadyReady) return alreadyReady;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      input.ensureIdentityReady(fingerprint),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          resolve,
          input.waitMs ?? LOGOUT_ENGINE_READY_WAIT_MS,
        );
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  return resolveReadyEngineClientForIdentity(
    engineHost.getHostSnapshot(),
    tearleads.identity.signingFingerprint,
  );
}
