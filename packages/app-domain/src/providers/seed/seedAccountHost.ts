import type { SeedSession } from "./seedSession";

/** A signed-in session of an account the seed derives from the owner's key. */
export interface SeedAccountSession extends SeedSession {
  readonly userId: string;
}

export interface RegisteredSeedAccount {
  /** False when the key's account already existed and nothing was created. */
  readonly created: boolean;
  readonly organizationId: string;
  readonly userId: string;
}

/**
 * What seeding needs from its host to act as the accounts it derives from the
 * owner's key: the roster's members and the read-only collaborator. The CLI
 * signs them in over in-memory native databases, the browser over in-memory
 * databases in a dedicated worker; neither keeps anything once a session ends.
 */
export interface SeedAccountHost {
  /**
   * The URL the identity links these accounts exchange name. The links only
   * carry keys between the owner and the accounts, and are never opened.
   */
  readonly identityLinkUrl: string;
  /** Creates the account a recovery key derives unless the API knows it. */
  registerAccount(recoveryKey: string): Promise<RegisteredSeedAccount>;
  /**
   * Signs in as the recovery key's identity in a session of its own, runs
   * `work`, then revokes the session and discards its local data.
   */
  withSession<T>(
    recoveryKey: string,
    work: (session: SeedAccountSession) => Promise<T>,
  ): Promise<T>;
}

interface HeldSession {
  readonly closed: Promise<void>;
  readonly opened: Promise<SeedAccountSession>;
  readonly release: () => void;
}

function holdSession(host: SeedAccountHost, recoveryKey: string): HeldSession {
  let resolveOpened: (session: SeedAccountSession) => void = () => undefined;
  let rejectOpened: (error: unknown) => void = () => undefined;
  const opened = new Promise<SeedAccountSession>((resolve, reject) => {
    resolveOpened = resolve;
    rejectOpened = reject;
  });
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const closed = host.withSession(recoveryKey, async (session) => {
    resolveOpened(session);
    await released;
  });
  // A sign-in that fails never opens; whoever waits on it sees why. Once the
  // session opened, this rejection is a no-op and closing reports it instead.
  closed.catch(rejectOpened);
  return { closed, opened, release };
}

/**
 * Closes held sessions newest first, so hosts that nest per-session state
 * (the CLI's console labelling) unwind it in order. Every session closes even
 * when one fails; the first failure is thrown once all have settled.
 */
async function closeHeldSessions(
  held: ReadonlyMap<string, HeldSession>,
): Promise<void> {
  let firstFailure: { readonly error: unknown } | null = null;
  for (const session of [...held.values()].reverse()) {
    session.release();
    try {
      await session.closed;
    } catch (error) {
      firstFailure ??= { error };
    }
  }
  if (firstFailure) throw firstFailure.error;
}

/**
 * Runs `work` with a host whose sessions stay signed in, one per recovery key,
 * until `work` settles, so an account that makes several edits signs in once
 * instead of once per edit. Every session it opened is revoked before this
 * settles; a failure to close one is thrown only when `work` succeeded.
 */
export async function withPooledSeedSessions<T>(
  host: SeedAccountHost,
  work: (pooled: SeedAccountHost) => Promise<T>,
): Promise<T> {
  const held = new Map<string, HeldSession>();
  // Once `work` settles the pool's sessions are revoked; a call after that
  // would get a revoked session or one nothing closes.
  let open = true;
  const pooled: SeedAccountHost = {
    identityLinkUrl: host.identityLinkUrl,
    registerAccount: (recoveryKey) => host.registerAccount(recoveryKey),
    async withSession(recoveryKey, use) {
      if (!open) throw new Error("The seed's account sessions are closed.");
      let entry = held.get(recoveryKey);
      if (!entry) {
        entry = holdSession(host, recoveryKey);
        held.set(recoveryKey, entry);
      }
      let session: SeedAccountSession;
      try {
        session = await entry.opened;
      } catch (error) {
        // A failed sign-in left nothing to close; the next call signs in anew.
        if (held.get(recoveryKey) === entry) held.delete(recoveryKey);
        throw error;
      }
      return use(session);
    },
  };
  let result: T;
  try {
    result = await work(pooled);
  } catch (error) {
    open = false;
    await closeHeldSessions(held).catch(() => undefined);
    throw error;
  }
  open = false;
  await closeHeldSessions(held);
  return result;
}
