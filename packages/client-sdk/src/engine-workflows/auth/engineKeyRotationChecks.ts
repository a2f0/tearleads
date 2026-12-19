import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import { resolveRootPublicKeys } from "./engineDeviceIdentityHelpers";
import { flushEnginePersonalOrgRotation } from "./engineDevicesAndTwoFactor";
import type {
  KeyRotationCheck,
  KeyRotationOutcome,
} from "./engineKeyRotationMachine";

interface KeyRotationCheckContext {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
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
    const sameSignIn = tearleads.session.captureSignIn();
    const keyEpochCount = (await readOwnKeyEpochCount(context, userId)) ?? 1;
    const basis = `${userId}:${organizationId}:${keyEpochCount}`;
    if (
      keyEpochCount <= 1 ||
      basis === lastChecked ||
      !sameSignIn() ||
      // Signing out keeps the user's ID, and a retry can come due after it.
      !tearleads.session.isAuthenticated ||
      tearleads.session.userId !== userId ||
      // Without them the request below would end before it is sent.
      !resolveRootPublicKeys(tearleads.identity)
    ) {
      return "skipped";
    }
    await flushEnginePersonalOrgRotation(client, tearleads, {
      apiBaseUrl,
      organizationId,
      userId,
    });
    lastChecked = basis;
    return "checked";
  };
}
