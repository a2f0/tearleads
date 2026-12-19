import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import { projectEngineDirectoryAndGroups } from "../org/engineOrgReadModelAdapter";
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
 * What a check would be based on, or null if this install's own copy of the
 * organization shows that there is nothing for it to rotate: the user is no
 * admin, or is the only member and has never been given a new key.
 */
async function readSharedOrganizationBasis(
  context: KeyRotationCheckContext,
  { target, userId }: KeyRotationCheck,
): Promise<string | null> {
  const { organizationId } = target;
  const result = await context.client.dispatch({
    method: "getOrgReadModel",
    organizationId,
    requesterUserId: userId,
  });
  if (result.kind !== "orgReadModel") return null;
  const directory = projectEngineDirectoryAndGroups(
    result.readModel,
    userId,
  )?.directory;
  if (!directory?.currentUser.isOrgAdmin) return null;
  const keyEpochCount = (await readOwnKeyEpochCount(context, userId)) ?? 1;
  return directory.users.length > 1 || keyEpochCount > 1
    ? `${result.readModel.appliedCursor ?? ""}:${keyEpochCount}`
    : null;
}

/** The user's own groups only become stale when the user gets a new key. */
async function readPersonalOrganizationBasis(
  context: KeyRotationCheckContext,
  { userId }: KeyRotationCheck,
): Promise<string | null> {
  const keyEpochCount = (await readOwnKeyEpochCount(context, userId)) ?? 1;
  return keyEpochCount > 1 ? String(keyEpochCount) : null;
}

/**
 * Returns the function that runs one check. It reads local state first, and
 * sends nothing if that rules a check out. The engine does the rest: it reads
 * the groups again, rotates those still wrapped to an old key, and leaves alone
 * what another admin has rotated since.
 */
export function createKeyRotationChecker(
  context: KeyRotationCheckContext,
): (check: KeyRotationCheck) => Promise<KeyRotationOutcome> {
  const { apiBaseUrl, client, tearleads } = context;
  const checkedBasis = new Map<string, string>();
  return async (check) => {
    const sameSignIn = tearleads.session.captureSignIn();
    const { reason, target, userId } = check;
    const { kind, organizationId } = target;
    const shared = kind === "shared";
    const basis = shared
      ? await readSharedOrganizationBasis(context, check)
      : await readPersonalOrganizationBasis(context, check);
    if (basis === null || !sameSignIn() || tearleads.session.userId !== userId)
      return "skipped";
    const key = `${userId}:${organizationId}`;
    // Other members' removals are announced nowhere, so a new connection looks
    // at a shared organization again even when its feed has not moved.
    if (checkedBasis.get(key) === basis && !(shared && reason === "connection"))
      return "skipped";
    await flushEnginePersonalOrgRotation(client, tearleads, {
      apiBaseUrl,
      ...(shared ? { includeAllMembers: true } : {}),
      organizationId,
      userId,
    });
    checkedBasis.set(key, basis);
    return "checked";
  };
}
