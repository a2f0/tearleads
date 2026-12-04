import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import type { ArtifactSigner } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { and, eq, sql } from "drizzle-orm";

export interface LoadedDeviceSignerKey {
  readonly removed: boolean;
  readonly signingPublicKey: Uint8Array;
}

/**
 * The public key of the user's device whose signing key has `fingerprint`,
 * or null when the user has no such device, the citation does not hold, or
 * (unless `allowRemoved` is true) the device has already been removed.
 *
 * A citation holds when it names this device and a state of the user's chain
 * in which the device was active: added at or before it, and not yet removed.
 * One statement, by the unique index on device signing keys.
 */
export async function loadDeviceSignerKey(
  executor: DatabaseSession,
  input: {
    readonly allowRemoved?: boolean | undefined;
    readonly cited: ArtifactSigner;
    readonly fingerprint: string;
    readonly userId: string;
  },
): Promise<LoadedDeviceSignerKey | null> {
  const { cited } = input;
  // A device key signs only under its own device's name.
  if (cited.kind !== "device") return null;
  const [device] = await executor
    .select({
      addedVersion: userDevices.addedVersion,
      // Null when the user's chain holds no such state.
      citedVersion: sql<string | number | null>`(
        select ${userDeviceStates.version} from ${userDeviceStates}
        where ${userDeviceStates.userId} = ${input.userId}
          and ${userDeviceStates.stateHash} = ${cited.stateHash}
      )`,
      deviceId: userDevices.deviceId,
      removedVersion: userDevices.removedVersion,
      signingPublicKey: userDevices.signingPublicKey,
    })
    .from(userDevices)
    .where(
      and(
        eq(userDevices.userId, input.userId),
        eq(userDevices.signingKeyFingerprint, input.fingerprint),
      ),
    )
    .limit(1);
  if (!device) return null;
  if (!input.allowRemoved && device.removedVersion !== null) return null;
  // A driver may hand a bigint back as text; the columns beside it are
  // already numbers, so compare numbers.
  const version =
    device.citedVersion === null ? null : Number(device.citedVersion);
  if (
    cited.deviceId !== device.deviceId ||
    version === null ||
    device.addedVersion > version ||
    (device.removedVersion !== null && device.removedVersion <= version)
  ) {
    return null;
  }
  return {
    removed: device.removedVersion !== null,
    signingPublicKey: base64ToBytes(device.signingPublicKey),
  };
}
