import { get, setKeepTtl } from "../adapters/keyValueStore";
import type { SessionData } from "../validators/session";
import { parseSessionData, sessionKey } from "./session";

/**
 * Rewrites one live session and keeps its expiry. False when the session is
 * gone, or when `change` returns null to leave it as it is.
 */
export async function updateLiveSession(
  sessionToken: string,
  change: (session: SessionData) => SessionData | null,
): Promise<boolean> {
  const key = sessionKey(sessionToken);
  const raw = await get(key);
  const session = raw === null ? null : parseSessionData(raw);
  const next = session && change(session);
  if (!next) return false;
  await setKeepTtl(key, JSON.stringify(next));
  return true;
}
