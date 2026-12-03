import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import { type ArtifactSigner, parseArtifactSigner } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { and, eq, sql } from "drizzle-orm";
import {
  loadSignerFingerprint,
  loadSignerRow,
} from "../access/read/signerRows";
import type { SignerCache } from "../utils/principalHistoryWork";

export type { SignerCache };

export async function assertSignerFingerprintCurrent(
  executor: DatabaseSession,
  input: {
    readonly error: (message: string, status: 403) => Error;
    readonly fingerprint: string;
    readonly userId: string;
  },
): Promise<void> {
  const fingerprint = await loadSignerFingerprint(executor, input.userId);
  if (!fingerprint || fingerprint !== input.fingerprint) {
    throw input.error("Forbidden", 403);
  }
}

/**
 * What a device key is being asked to have signed:
 *
 * - `session`: whatever the session signs next. The device must be active.
 * - `submitted`: an artifact arriving now, whose device name is `cited`. The
 *   device must be active and the citation must hold.
 * - `stored`: an artifact accepted earlier. Only the citation must hold, so
 *   what a device signed before its removal still verifies.
 */
type DeviceSignerUse =
  | { readonly kind: "session" }
  | { readonly kind: "stored" | "submitted"; readonly cited: ArtifactSigner };

/**
 * The public key of the user's device whose signing key has `fingerprint`,
 * or null when the user has no such device or `use` does not allow it.
 *
 * A citation holds when it names this device and a state of the user's chain
 * in which the device was active: added at or before it, and not yet removed.
 * One statement, by the unique index on device signing keys.
 */
async function loadDeviceSignerKey(
  executor: DatabaseSession,
  input: {
    readonly fingerprint: string;
    readonly use: DeviceSignerUse;
    readonly userId: string;
  },
): Promise<Uint8Array | null> {
  const { use } = input;
  if (use.kind !== "session" && use.cited.kind !== "device") return null;
  const cited = use.kind === "session" ? null : use.cited;
  const citedVersion =
    cited?.kind === "device"
      ? sql<string | number | null>`(
          select ${userDeviceStates.version} from ${userDeviceStates}
          where ${userDeviceStates.userId} = ${input.userId}
            and ${userDeviceStates.stateHash} = ${cited.stateHash}
        )`
      : sql<null>`null`;
  const [device] = await executor
    .select({
      addedVersion: userDevices.addedVersion,
      citedVersion,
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
  if (use.kind !== "stored" && device.removedVersion !== null) return null;
  if (cited?.kind === "device") {
    // A bigint arrives as text, and null when the user's chain holds no
    // such state.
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
  }
  return base64ToBytes(device.signingPublicKey);
}

/** The artifact whose signer is being resolved, by its signed device name. */
export interface SignerArtifact {
  /** An access event's `signerDeviceId` or a write header's `writerDeviceId`. */
  readonly deviceName: string;
  /** Accepted earlier, so its device may have been removed since. */
  readonly stored?: boolean;
}

/**
 * The public key behind `fingerprint` for `userId`: the user's root signing
 * key, or the signing key of one of their devices (#3503).
 *
 * Without `artifact` this is the key the session signs with, which for a
 * device must be active. With it, the artifact's device name must agree with
 * the key: a root key signs under any name but a device's, and a device key
 * only under its own name citing a state it was active in. A submitted
 * artifact's device must also be active now; a stored one's need not be.
 */
export async function loadSignerPublicKey(
  executor: DatabaseSession,
  input: {
    readonly artifact?: SignerArtifact | undefined;
    readonly error: (message: string, status: 403) => Error;
    readonly fingerprint: string;
    readonly userId: string;
  },
  requestCache?: SignerCache,
): Promise<Uint8Array> {
  const user = await loadSignerRow(executor, input.userId, requestCache);
  if (!user) throw input.error("Forbidden", 403);
  const cited = input.artifact
    ? parseArtifactSigner(input.artifact.deviceName)
    : null;
  if (user.fingerprint === input.fingerprint) {
    if (cited?.kind === "device") throw input.error("Forbidden", 403);
    return base64ToBytes(user.signingPublicKey);
  }
  const deviceKey = await loadDeviceSignerKey(executor, {
    fingerprint: input.fingerprint,
    use: cited
      ? { kind: input.artifact?.stored ? "stored" : "submitted", cited }
      : { kind: "session" },
    userId: input.userId,
  });
  if (!deviceKey) throw input.error("Forbidden", 403);
  return deviceKey;
}
