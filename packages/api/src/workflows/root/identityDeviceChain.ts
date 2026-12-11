import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import type { RootIdentityDeviceChainResponse } from "@tearleads/validators/response";
import {
  and,
  count,
  eq,
  isNotNull,
  isNull,
  max,
  type SQL,
  sql,
} from "drizzle-orm";
import { jsonByteFloorExpression as jsonBytes } from "../../utils/postgresSql";

function readCount(value: unknown): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (
    typeof parsed !== "number" ||
    !Number.isSafeInteger(parsed) ||
    parsed < 0
  ) {
    throw new Error("Unexpected device chain measurement");
  }
  return parsed;
}

/**
 * How long and how large one identity's device chain is, or null when it
 * stores no state. One statement: the states aggregate by the `(user_id,
 * version)` primary key, and each device count is a subquery on the
 * `(user_id, device_id)` primary key.
 */
export async function loadRootIdentityDeviceChain(
  executor: DatabaseSession,
  userId: string,
): Promise<RootIdentityDeviceChainResponse | null> {
  const deviceCount = (removed: SQL) =>
    sql`(${executor
      .select({ devices: count() })
      .from(userDevices)
      .where(and(eq(userDevices.userId, userId), removed))})`.mapWith(
      readCount,
    );
  // Envelopes and the keyring are kept on the head alone, so summing them
  // over every state counts the head's.
  const stateBytes = sql`${jsonBytes(userDeviceStates.state)}
    + coalesce(${jsonBytes(userDeviceStates.keyEnvelopes)}, 0)
    + coalesce(${jsonBytes(userDeviceStates.sealedUserKeyring)}, 0)`;
  const [chain] = await executor
    .select({
      activeDeviceCount: deviceCount(isNull(userDevices.removedVersion)),
      byteLength: sql`coalesce(sum(${stateBytes}), 0)`.mapWith(readCount),
      headStoredAt: max(userDeviceStates.createdAt),
      keyEpoch: max(userDeviceStates.keyEpoch),
      length: max(userDeviceStates.version),
      removedDeviceCount: deviceCount(isNotNull(userDevices.removedVersion)),
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, userId));
  if (
    !chain ||
    chain.length === null ||
    chain.keyEpoch === null ||
    chain.headStoredAt === null
  ) {
    return null;
  }
  return {
    activeDeviceCount: chain.activeDeviceCount,
    byteLength: chain.byteLength,
    headStoredAt: chain.headStoredAt.toISOString(),
    keyEpoch: chain.keyEpoch,
    length: chain.length,
    removedDeviceCount: chain.removedDeviceCount,
  };
}
