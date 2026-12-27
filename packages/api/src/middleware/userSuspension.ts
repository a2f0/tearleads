import {
  type DatabaseSession,
  db as defaultDb,
} from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { activeDeviceIdsSql } from "./userActivity";

/**
 * Whether the user's session must end: the user is suspended, or the session
 * belongs to a device the user's device chain no longer holds active.
 */
export type UserSuspensionCheck = (
  userId: string,
  deviceId?: string | null,
) => Promise<boolean>;

/**
 * Whether a platform operator has suspended the user or the session's device
 * was removed. Websocket liveness checks ask, so a socket that a suspension's
 * or a removal's sweep missed closes on its next check; `requireAuth` reads standing with its activity stamp instead
 * (`createRecordActivityUnlessSuspended`).
 */
function createIsUserSuspended(db: DatabaseSession): UserSuspensionCheck {
  return async (userId, deviceId) => {
    const [row] = await db
      .select({
        deletedAt: users.deletedAt,
        suspendedAt: users.suspendedAt,
        activeDeviceIds: activeDeviceIdsSql,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (row?.deletedAt || row?.suspendedAt) return true;
    return Boolean(deviceId) && !row?.activeDeviceIds.includes(deviceId ?? "");
  };
}

export const isUserSuspended = createIsUserSuspended(defaultDb);
