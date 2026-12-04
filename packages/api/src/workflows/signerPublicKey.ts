import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { type AccessEvent, parseArtifactSigner } from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  loadDeviceSignerKey,
  loadSignerFingerprint,
  loadSignerRow,
  signerCacheFor,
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
  const allowRemoved = Boolean(input.artifact.stored);
  const cache = allowRemoved
    ? signerCacheFor(executor, requestCache)
    : undefined;
  if (allowRemoved && cache) {
    const cacheKey = `device:${input.userId}:${input.artifact.deviceName}:${input.fingerprint}`;
    let cached = cache.get(cacheKey);
    if (!cached) {
      cached = loadDeviceSignerKey(executor, {
        allowRemoved: true,
        cited,
        fingerprint: input.fingerprint,
        userId: input.userId,
      }).then((deviceKey) =>
        deviceKey
          ? {
              fingerprint: input.fingerprint,
              signingPublicKey: bytesToBase64(deviceKey.signingPublicKey),
            }
          : undefined,
      );
      cache.set(cacheKey, cached);
    }
    const forget = () => {
      if (cache.get(cacheKey) === cached) cache.delete(cacheKey);
    };
    let resolved: Awaited<typeof cached>;
    try {
      resolved = await cached;
    } catch (error) {
      forget();
      throw error;
    }
    if (!resolved) {
      forget();
      throw input.error("Forbidden", 403);
    }
    return base64ToBytes(resolved.signingPublicKey);
  }
  const deviceKey = await loadDeviceSignerKey(executor, {
    allowRemoved,
    cited,
    fingerprint: input.fingerprint,
    userId: input.userId,
  });
  if (!deviceKey) throw input.error("Forbidden", 403);
  return deviceKey.signingPublicKey;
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
