import { get, replaceKeepTtl } from "../adapters/keyValueStore";
import { parseSessionData, type SessionData } from "../validators/session";

export interface LiveSessionStore {
  readonly get: (key: string) => Promise<string | null>;
  /** Writes only over `expected`, and answers whether it did. */
  readonly replaceKeepTtl: (
    key: string,
    expected: string,
    value: string,
  ) => Promise<boolean>;
}

/**
 * A round is lost only to another change of the same session, so this is how
 * many changes at the same time can get past one update.
 */
const MAX_ROUNDS = 32;

/**
 * Rewrites one live session and keeps its expiry. `change` gets the session as
 * the write replaces it, so changes at the same time never undo each other.
 * `read` is what the caller read before, which saves reading it again when
 * nothing has changed. False when the session is gone, or when `change` returns
 * null to leave it as it is.
 */
export async function updateLiveSession(
  key: string,
  change: (session: SessionData) => SessionData | null,
  read: string | null = null,
  store: LiveSessionStore = { get, replaceKeepTtl },
): Promise<boolean> {
  let raw = read;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    raw ??= await store.get(key);
    if (raw === null) return false;
    const session = parseSessionData(raw);
    const next = session && change(session);
    if (!next) return false;
    if (await store.replaceKeepTtl(key, raw, JSON.stringify(next))) return true;
    raw = null;
  }
  throw new Error("The session changed during every attempt to update it");
}
