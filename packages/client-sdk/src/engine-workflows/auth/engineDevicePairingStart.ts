import type { UserDeviceDescriptor } from "@tearleads/crypto";
import type { StartDevicePairingOutcome } from "../../client";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import { resolveBoundUserIdStrictly } from "./engineAuthLoginHelpers";
import {
  ensureUnauthenticatedEngineSyncActive,
  mapDeviceDescriptorInput,
  refuseIfKeptOffline,
} from "./engineAuthSessionHelpers";

export const DEVICE_STILL_REGISTERED_REASON =
  "This device is still registered with this account, so no other one takes its place. Sign in instead.";

/** Whether the engine refused a pairing because this install's device is in use. */
export function isDeviceStillRegistered(error: unknown): boolean {
  return (
    error instanceof EngineRemoteWorkflowError &&
    error.errorCode === "device_still_registered"
  );
}

export type EngineStartDevicePairingOutcome =
  | StartDevicePairingOutcome
  /** The server knows the device of this install, so no pairing was started. */
  | { readonly status: "still-registered" };

/** The account that a pairing is meant for. */
export interface EngineDevicePairingAccount {
  /** Any account that approves, and not the one that this install belongs to. */
  readonly any: boolean;
  readonly apiBaseUrl: string;
  readonly tearleads: Tearleads;
}

async function resolvePairingUserId(
  client: EngineClient,
  { any, apiBaseUrl, tearleads }: EngineDevicePairingAccount,
): Promise<string | null> {
  if (any) return null;
  const apiOrigin = resolveCanonicalApiOrigin(apiBaseUrl);
  const bound = apiOrigin
    ? await resolveBoundUserIdStrictly(client, apiOrigin, tearleads)
    : null;
  if (!bound?.ok) {
    throw new Error("The account of this device could not be read.");
  }
  return bound.userId;
}

/**
 * Starts a pairing that another device approves.
 *
 * An install that was removed may not have heard of it. So the engine first asks
 * the server about the device that it stored for `account`. If that one is still
 * registered, an approval would only add a device that this install then refuses.
 * Without an `account` it asks nothing.
 */
export function startEngineDevicePairing(
  client: EngineClient,
  descriptor?: UserDeviceDescriptor | undefined,
): Promise<StartDevicePairingOutcome>;
export function startEngineDevicePairing(
  client: EngineClient,
  descriptor: UserDeviceDescriptor | undefined,
  account: EngineDevicePairingAccount | undefined,
): Promise<EngineStartDevicePairingOutcome>;
export async function startEngineDevicePairing(
  client: EngineClient,
  descriptor?: UserDeviceDescriptor | undefined,
  account?: EngineDevicePairingAccount | undefined,
): Promise<EngineStartDevicePairingOutcome> {
  try {
    let userId: string | null = null;
    if (account) {
      refuseIfKeptOffline(account.tearleads, "startDevicePairing");
      // A sign-out stops the engine.
      await ensureUnauthenticatedEngineSyncActive(
        client,
        account.apiBaseUrl,
        account.tearleads.identity.signingFingerprint,
      );
      userId = await resolvePairingUserId(client, account);
    }
    const claimToken = generateEngineClaimToken();
    const mappedDescriptor = mapDeviceDescriptorInput(descriptor);
    const data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      ...(mappedDescriptor ? { descriptor: mappedDescriptor } : {}),
      operation: "startDevicePairing",
      ...(userId ? { userId } : {}),
    });
    const pairingId = readNonEmptyString(readRecordField(data, "pairingId"));
    const sasCode = readNonEmptyString(readRecordField(data, "sasCode"));
    const token = readNonEmptyString(readRecordField(data, "pairingToken"));
    const expiresAt = readNonEmptyString(readRecordField(data, "expiresAt"));
    if (!pairingId || !sasCode || !token || !expiresAt) {
      return {
        reason: "Incomplete pairing response from engine.",
        status: "unavailable",
      };
    }
    return {
      pairing: { expiresAt, pairingId, sasCode, token },
      status: "started",
    };
  } catch (error: unknown) {
    if (isDeviceStillRegistered(error)) return { status: "still-registered" };
    return { reason: unknownErrorMessage(error), status: "unavailable" };
  }
}
