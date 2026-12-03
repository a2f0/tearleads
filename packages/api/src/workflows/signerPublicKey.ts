import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import {
  type AccessEvent,
  type ArtifactSigner,
  parseArtifactSigner,
} from "@tearleads/crypto";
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
 * What a device key is being asked to have signed, with the device name the
 * artifact cites:
 *
 * - `submitted`: an artifact arriving now. The device must be active and the
 *   citation must hold.
 * - `stored`: an artifact accepted earlier. Only the citation must hold, so
 *   what a device signed before its removal still verifies.
 */
interface DeviceSignerUse {
  readonly kind: "stored" | "submitted";
  readonly cited: ArtifactSigner;
}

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
  const { cited, kind } = input.use;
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
  if (kind === "submitted" && device.removedVersion !== null) return null;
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
 * The user's root signing key, when `fingerprint` is its fingerprint. Callers
 * that check no artifact's device name use this, so a device key is refused:
 * the key a session signs with, and signed records that carry no device name.
 */
export async function loadSignerPublicKey(
  executor: DatabaseSession,
  input: {
    readonly error: (message: string, status: 403) => Error;
    readonly fingerprint: string;
    readonly userId: string;
  },
  requestCache?: SignerCache,
): Promise<Uint8Array> {
  const user = await loadSignerRow(executor, input.userId, requestCache);
  if (!user || user.fingerprint !== input.fingerprint) {
    throw input.error("Forbidden", 403);
  }

  return base64ToBytes(user.signingPublicKey);
}

/** Who a submitted artifact says signed it, read before it is parsed. */
export interface RequestSigner {
  readonly deviceName: string;
  readonly fingerprint: string;
}

function requestString(record: unknown, key: string): string {
  const value =
    typeof record === "object" && record !== null
      ? Reflect.get(record, key)
      : undefined;
  return typeof value === "string" ? value : "";
}

/**
 * The signer an access event names, as a request carries it. A record that
 * names none resolves no key, so the request is refused as forbidden before
 * its own parser reads its shape.
 */
export function requestEventSigner(event: unknown): RequestSigner {
  return {
    deviceName: requestString(event, "signerDeviceId"),
    fingerprint: requestString(event, "signerKeyFingerprint"),
  };
}

/** The signer a write header names, as a request carries it. */
export function requestHeaderSigner(writeHeader: unknown): RequestSigner {
  return {
    deviceName: requestString(writeHeader, "writerDeviceId"),
    fingerprint: requestString(writeHeader, "writerKeyFingerprint"),
  };
}

/** The signers of the write headers a request's updates carry. */
export function outgoingWriteHeaderSigners(
  updates: readonly { readonly writeHeader: unknown }[],
): RequestSigner[] {
  return updates.map((update) => requestHeaderSigner(update.writeHeader));
}

/**
 * The one public key that signed every artifact of a request made by
 * `userId`: the user's root signing key, or the key of one of their active
 * devices (#3503). Which key opened the session does not matter: a
 * signature authenticates its artifact, and the session only has to be the
 * signer's.
 *
 * `signers` lists every artifact the caller goes on to verify under the key
 * returned. They must name one key. A root key signs under any name but a
 * device's; a device must be active, and each name must be its own, citing a
 * state it was active in. Each distinct name costs a device one statement.
 */
export async function loadRequestSignerPublicKey(
  executor: DatabaseSession,
  input: {
    readonly error: (message: string, status: 403) => Error;
    readonly signers: readonly RequestSigner[];
    readonly userId: string;
  },
  requestCache?: SignerCache,
): Promise<Uint8Array> {
  const [first] = input.signers;
  if (
    !first ||
    input.signers.some((signer) => signer.fingerprint !== first.fingerprint)
  ) {
    throw input.error("Forbidden", 403);
  }
  let key: Uint8Array | null = null;
  // One read of the user's row serves every name.
  const cache: SignerCache = requestCache ?? new Map();
  // Sequential: the statements share one connection.
  for (const deviceName of new Set(input.signers.map((s) => s.deviceName))) {
    key = await loadArtifactSignerPublicKey(
      executor,
      {
        artifact: { deviceName },
        error: input.error,
        fingerprint: first.fingerprint,
        userId: input.userId,
      },
      cache,
    );
  }
  if (!key) throw input.error("Forbidden", 403);
  return key;
}

/**
 * The public key that signed `artifact` for `userId`: the user's root signing
 * key, or the signing key of one of their devices (#3503).
 *
 * The artifact's device name must agree with the key: a root key signs under
 * any name but a device's, and a device key only under its own name citing a
 * state it was active in. A submitted artifact's device must also be active
 * now; a stored one's need not be.
 */
export async function loadArtifactSignerPublicKey(
  executor: DatabaseSession,
  input: {
    readonly artifact: SignerArtifact;
    readonly error: (message: string, status: 403) => Error;
    readonly fingerprint: string;
    readonly userId: string;
  },
  requestCache?: SignerCache,
): Promise<Uint8Array> {
  const user = await loadSignerRow(executor, input.userId, requestCache);
  if (!user) throw input.error("Forbidden", 403);
  const cited = parseArtifactSigner(input.artifact.deviceName);
  if (user.fingerprint === input.fingerprint) {
    if (cited.kind === "device") throw input.error("Forbidden", 403);
    return base64ToBytes(user.signingPublicKey);
  }
  const deviceKey = await loadDeviceSignerKey(executor, {
    fingerprint: input.fingerprint,
    use: { kind: input.artifact.stored ? "stored" : "submitted", cited },
    userId: input.userId,
  });
  if (!deviceKey) throw input.error("Forbidden", 403);
  return deviceKey;
}

/** The key that signed an access event stored earlier. */
export function loadStoredAccessEventSigner(
  executor: DatabaseSession,
  input: {
    readonly error: (message: string, status: 403) => Error;
    readonly event: Pick<
      AccessEvent,
      "signerDeviceId" | "signerKeyFingerprint" | "signerUserId"
    >;
  },
  requestCache?: SignerCache,
): Promise<Uint8Array> {
  return loadArtifactSignerPublicKey(
    executor,
    {
      artifact: { deviceName: input.event.signerDeviceId, stored: true },
      error: input.error,
      fingerprint: input.event.signerKeyFingerprint,
      userId: input.event.signerUserId,
    },
    requestCache,
  );
}
