import type { SessionData } from "../validators/session";
import { type LiveSessionStore, updateLiveSession } from "./liveSessionUpdate";

const SESSION_ACTIVITY_UPDATE_INTERVAL_MS = 60000;
const MAX_SESSION_IP_ADDRESSES = 64;

export function withSessionActivity(
  session: SessionData,
  ipAddress: string | null,
  lastActiveAt: number,
): SessionData {
  const nextIpAddresses =
    ipAddress && !session.ipAddresses.includes(ipAddress)
      ? [...session.ipAddresses, ipAddress].slice(-MAX_SESSION_IP_ADDRESSES)
      : session.ipAddresses;

  return {
    ...session,
    ipAddresses: nextIpAddresses,
    // A request that was slow to get here does not turn the time back.
    lastActiveAt: Math.max(session.lastActiveAt, lastActiveAt),
    lastActiveIp: ipAddress ?? session.lastActiveIp,
  };
}

export function shouldUpdateSessionActivity(
  session: SessionData,
  ipAddress: string | null,
  now: number,
): boolean {
  return (
    now - session.lastActiveAt >= SESSION_ACTIVITY_UPDATE_INTERVAL_MS ||
    (ipAddress !== null &&
      (session.lastActiveIp !== ipAddress ||
        !session.ipAddresses.includes(ipAddress)))
  );
}

/**
 * Best-effort: a failed session-store write is logged, never surfaced. The
 * user row's activity stamp travels with the standing check instead.
 */
export async function persistSessionActivity(input: {
  readonly ipAddress: string | null;
  readonly key: string;
  readonly lastActiveAt: number;
  /** The session as this request read it. It may have changed since then. */
  readonly read: string;
  readonly store: LiveSessionStore;
}): Promise<void> {
  const { ipAddress, key, lastActiveAt, read, store } = input;
  try {
    await updateLiveSession(
      key,
      // Requests often come in bursts. One of them stores the activity, which
      // leaves the others from its address with nothing to add.
      (session) =>
        shouldUpdateSessionActivity(session, ipAddress, lastActiveAt)
          ? withSessionActivity(session, ipAddress, lastActiveAt)
          : null,
      read,
      store,
    );
  } catch (error) {
    console.error("Failed to update session activity metadata:", error);
  }
}
