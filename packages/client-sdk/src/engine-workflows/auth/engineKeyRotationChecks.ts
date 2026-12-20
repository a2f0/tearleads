import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { createClientQueue } from "../engineClientQueue";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import { resolveRootPublicKeys } from "./engineDeviceIdentityHelpers";
import {
  flushEnginePersonalOrgRotation,
  lookAtSharedOrganizationKeys,
} from "./engineDevicesAndTwoFactor";
import { reportGroupKeyRefusals } from "./engineGroupKeyRefusals";
import type {
  KeyRotationCheck,
  KeyRotationOutcome,
} from "./engineKeyRotationMachine";

interface KeyRotationCheckContext {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  /** Aborts once the host has let go of the binding. */
  readonly released: AbortSignal;
  readonly tearleads: Tearleads;
}

/** How many of the user's keys this install holds, or null if not enrolled. */
async function readOwnKeyEpochCount(
  { apiBaseUrl, client }: KeyRotationCheckContext,
  userId: string,
): Promise<number | null> {
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!identityTrustDomain) return null;
  const result = await client.dispatch({
    identityTrustDomain,
    method: "getDeviceEnrollment",
    userId,
  });
  return result.kind === "deviceEnrollment" &&
    result.enrollment?.status === "enrolled"
    ? (result.enrollment.keyEpochCount ?? null)
    : null;
}

/**
 * Runs `work` while `userId` stays signed in, with a signal that aborts once
 * that ends. Returns null if it ended, or was over before.
 */
async function whileSignedIn<T>(
  { session }: Tearleads,
  userId: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const ended = new AbortController();
  const endIfChanged = () => {
    // Signing out keeps the user's ID, and a check can start after it.
    if (!session.isAuthenticated || session.userId !== userId) ended.abort();
  };
  const unsubscribe = session.subscribe(endIfChanged);
  try {
    endIfChanged();
    return ended.signal.aborted ? null : await work(ended.signal);
  } catch (error) {
    if (ended.signal.aborted) return null;
    throw error;
  } finally {
    unsubscribe();
  }
}

/**
 * Returns the function that runs one check. It reads local state first, and
 * sends nothing if this install knows of no new key, or if this host has
 * checked the groups against the newest one already. The engine does the rest:
 * it reads the groups again and rotates those still wrapped to an old key.
 */
export function createKeyRotationChecker(
  context: KeyRotationCheckContext,
): (check: KeyRotationCheck) => Promise<KeyRotationOutcome> {
  const { apiBaseUrl, client, tearleads } = context;
  let lastChecked: string | null = null;
  return async ({ organizationId, userId }) => {
    const outcome = await whileSignedIn(tearleads, userId, async (signal) => {
      const keyEpochCount = (await readOwnKeyEpochCount(context, userId)) ?? 1;
      const basis = `${userId}:${organizationId}:${keyEpochCount}`;
      if (
        keyEpochCount <= 1 ||
        basis === lastChecked ||
        // Without them the request below would end before it is sent.
        !resolveRootPublicKeys(tearleads.identity)
      ) {
        return "skipped";
      }
      await flushEnginePersonalOrgRotation(client, tearleads, {
        apiBaseUrl,
        organizationId,
        signal,
        userId,
      });
      lastChecked = basis;
      return "checked";
    });
    return outcome ?? "skipped";
  };
}

const enqueueLook = createClientQueue();

/**
 * Returns the function that checks one shared organization. The engine decides
 * from local state whether a look at the members' keys is due, and sends nothing
 * otherwise. A look at a large organization takes several runs, and whatever
 * else waits for the engine gets its turn between them. The engine remembers one
 * unfinished look, so only one organization is looked at at a time.
 */
export function createSharedKeyRotationChecker(
  context: KeyRotationCheckContext,
): (check: KeyRotationCheck) => Promise<KeyRotationOutcome> {
  const { apiBaseUrl, client, released, tearleads } = context;
  const look = async (
    organizationId: string,
    userId: string,
    signal: AbortSignal,
  ): Promise<KeyRotationOutcome> => {
    if (!resolveRootPublicKeys(tearleads.identity)) return "skipped";
    while (!released.aborted) {
      const run = await lookAtSharedOrganizationKeys(client, tearleads, {
        apiBaseUrl,
        organizationId,
        signal,
        userId,
      });
      if (run.status === "continue") continue;
      reportGroupKeyRefusals(client, organizationId, run.refusals);
      // These groups keep their keys, and the engine decides when to try again.
      if (run.status === "refused") {
        for (const { groupId, reason } of run.refusals)
          tearleads.logError(`The key of group ${groupId} was refused`, reason);
      }
      return "checked";
    }
    return "skipped";
  };
  return async ({ organizationId, userId }) =>
    (await enqueueLook(client, () =>
      whileSignedIn(tearleads, userId, (signal) =>
        look(organizationId, userId, signal),
      ),
    )) ?? "skipped";
}
