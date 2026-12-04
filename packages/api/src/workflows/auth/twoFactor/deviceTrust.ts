import { bytesToHex, generateChallenge } from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { sha256Hex } from "../../../utils/sha256";

const DEVICE_TRUST_PREFIX = "two-factor-device:";
const DEVICE_TRUST_TTL_SECONDS = 30 * 24 * 60 * 60;
const SINGLE_USE_DEVICE_TRUST_TTL_SECONDS = 60;

export interface DeviceTrustStore {
  readonly get: (key: string) => Promise<string | null>;
  readonly getdel?: ((key: string) => Promise<string | null>) | undefined;
  readonly del?: ((key: string) => Promise<void>) | undefined;
  readonly set: (
    key: string,
    value: string,
    ttlSeconds?: number,
  ) => Promise<void>;
}

/**
 * A remembered device stands in for a code until it expires. The store keeps
 * only the token's hash, keyed to the user and the moment two-factor was
 * turned on, so turning it off (or off and on again) forgets every device.
 */
interface DeviceTrustRecord {
  readonly enabledAt: number;
  readonly singleUse?: boolean | undefined;
  readonly userId: string;
}

function deviceTrustKey(token: string): string {
  return `${DEVICE_TRUST_PREFIX}${sha256Hex(token)}`;
}

export async function issueTwoFactorDeviceToken(
  store: Pick<DeviceTrustStore, "set">,
  input: {
    readonly enabledAt: Date;
    readonly singleUse?: boolean | undefined;
    readonly userId: string;
  },
): Promise<string> {
  const token = bytesToHex(generateChallenge(32));
  const record: DeviceTrustRecord = {
    enabledAt: input.enabledAt.getTime(),
    ...(input.singleUse ? { singleUse: true } : {}),
    userId: input.userId,
  };
  await store.set(
    deviceTrustKey(token),
    JSON.stringify(record),
    input.singleUse
      ? SINGLE_USE_DEVICE_TRUST_TTL_SECONDS
      : DEVICE_TRUST_TTL_SECONDS,
  );
  return token;
}

export async function isTrustedTwoFactorDevice(
  store: Pick<DeviceTrustStore, "del" | "get" | "getdel">,
  input: {
    readonly enabledAt: Date;
    readonly token: string;
    readonly userId: string;
  },
): Promise<boolean> {
  const key = deviceTrustKey(input.token);
  const raw = await store.get(key);
  if (!raw) return false;
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isPlainObject(record)) return false;
  const { enabledAt, singleUse, userId } = record;
  if (userId !== input.userId || enabledAt !== input.enabledAt.getTime()) {
    return false;
  }
  if (singleUse === true) {
    // Atomically consume single-use handoff tokens so they can never be reused.
    if (store.getdel) {
      return (await store.getdel(key)) === raw;
    }
    await store.del?.(key);
  }
  return true;
}
