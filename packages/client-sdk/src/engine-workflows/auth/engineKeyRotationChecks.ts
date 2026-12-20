import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import { resolveRootPublicKeys } from "./engineDeviceIdentityHelpers";
import { runEnginePersonalOrgRotation } from "./engineDevicesAndTwoFactor";
import type {
  KeyRotationCheck,
  KeyRotationOutcome,
} from "./engineKeyRotationMachine";

interface KeyRotationCheckContext {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  /** Aborts once the host has let go. */
  readonly released: AbortSignal;
  readonly tearleads: Tearleads;
}

interface OwnKeys {
  /** How many of the user's keys this install holds. */
  readonly keyEpochCount: number;
  /** Whether it asked for a new key and has not followed that up. */
  readonly rotationMarked: boolean;
}

const NOT_ENROLLED: OwnKeys = { keyEpochCount: 0, rotationMarked: false };

async function readOwnKeys(
  { apiBaseUrl, client }: KeyRotationCheckContext,
  userId: string,
): Promise<OwnKeys> {
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!identityTrustDomain) return NOT_ENROLLED;
  const result = await client.dispatch({
    identityTrustDomain,
    method: "getDeviceEnrollment",
    userId,
  });
  return result.kind === "deviceEnrollment" &&
    result.enrollment?.status === "enrolled"
    ? {
        keyEpochCount: result.enrollment.keyEpochCount ?? 0,
        rotationMarked: result.enrollment.keyRotationMarked === true,
      }
    : NOT_ENROLLED;
}

/**
 * Runs `work` while `userId` stays signed in and the host is there, with a
 * signal that aborts once that ends. Returns null if it ended, or was over
 * before.
 */
async function whileSignedIn<T>(
  { released, tearleads: { session } }: KeyRotationCheckContext,
  userId: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const ended = new AbortController();
  const signal = AbortSignal.any([ended.signal, released]);
  // The same user can sign in again without a sign-out in between.
  const sameSignIn = session.captureSignIn();
  const endIfChanged = () => {
    // Signing out keeps the user's ID, and a check can start after it.
    if (!session.isAuthenticated || session.userId !== userId || !sameSignIn())
      ended.abort();
  };
  const unsubscribe = session.subscribe(endIfChanged);
  try {
    endIfChanged();
    if (signal.aborted) return null;
    const result = await work(signal);
    // It may rest on what was true before the sign-in changed.
    return signal.aborted ? null : result;
  } catch (error) {
    if (signal.aborted) return null;
    throw error;
  } finally {
    unsubscribe();
  }
}

/**
 * Returns the function that runs one check. It reads local state first, and
 * sends nothing if this install knows of no new key, or if this host has
 * checked the groups against the newest one already. A rotation that was asked
 * for here and not followed up is always checked, since its answer may have been
 * lost together with the new key. The engine does the rest: it reads the user's
 * own devices again if it has to, then the groups, and rotates those still
 * wrapped to an old key.
 */
export function createKeyRotationChecker(
  context: KeyRotationCheckContext,
): (check: KeyRotationCheck) => Promise<KeyRotationOutcome> {
  const { apiBaseUrl, client, tearleads } = context;
  let lastChecked: string | null = null;
  return async ({ organizationId, userId }) => {
    const outcome = await whileSignedIn(context, userId, async (signal) => {
      const { keyEpochCount, rotationMarked } = await readOwnKeys(
        context,
        userId,
      );
      const basis = `${userId}:${organizationId}:${keyEpochCount}`;
      if (
        (!rotationMarked && (keyEpochCount <= 1 || basis === lastChecked)) ||
        // Without them the request below would end before it is sent.
        !resolveRootPublicKeys(tearleads.identity)
      ) {
        return "skipped";
      }
      const status = await runEnginePersonalOrgRotation(client, tearleads, {
        apiBaseUrl,
        organizationId,
        signal,
        userId,
      });
      // The request may still arrive, so this stays due and is asked again.
      if (status === "unanswered") return "failed";
      lastChecked = basis;
      return "checked";
    });
    return outcome ?? "interrupted";
  };
}
