import { hasEngineCode } from "../engineErrorCode";
import { EngineRemoteWorkflowError } from "../engineRemoteWorkflowError";

/** What this session knows of the name in one signed state of a group. */
export type GroupNameState =
  | { readonly name: string; readonly status: "opened" }
  /** The engine had the key, and the name still did not open. */
  | { readonly status: "unreadable" }
  /** A key or an answer was missing, which may change at any time. */
  | {
      readonly attempts: number;
      readonly keyStates: string;
      /** Infinite if only new states of Admins or Members can help. */
      readonly retryAt: number;
      readonly status: "missed";
    };

export type GroupNameEvent =
  | { readonly name: string; readonly type: "opened" }
  | { readonly type: "unreadable" }
  | {
      readonly at: number;
      /** How many reads in a row have missed a name, with this one. */
      readonly attempt: number;
      readonly keyStates: string;
      /**
       * A `missed` name was asked for. A `postponed` one was not, because others
       * had failed before it, and a `refused` one would only fail again.
       */
      readonly type: "missed" | "postponed" | "refused";
    };

const FIRST_RETRY_MS = 10_000;
const LONGEST_RETRY_MS = 60_000;

/** One group may have a fault of its own. If two fail, the rest would as well. */
const MISSES_PER_READ = 2;

export function nextGroupNameState(
  state: GroupNameState | undefined,
  event: GroupNameEvent,
): GroupNameState {
  if (event.type === "opened") return { name: event.name, status: "opened" };
  if (state && state.status !== "missed") return state;
  if (event.type === "unreadable") return { status: "unreadable" };
  const { at, attempt, keyStates, type } = event;
  const wait = Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (attempt - 1));
  return {
    attempts: type === "postponed" ? attemptsOf(state) : attempt,
    keyStates,
    retryAt: type === "refused" ? Number.POSITIVE_INFINITY : at + wait,
    status: "missed",
  };
}

/**
 * Whether to read the name now. `keyStates` names the states of the groups that
 * hold the key. Reading a group makes the page read its names again, so a name
 * that was missed has to wait a little, or the two would go on for ever.
 */
export function isGroupNameDue(
  state: GroupNameState | undefined,
  keyStates: string,
  now: number,
): boolean {
  if (!state) return true;
  return (
    state.status === "missed" &&
    (state.keyStates !== keyStates || now >= state.retryAt)
  );
}

/** The name to show for a group whose name is not stored. */
export function shownGroupName(state: GroupNameState | undefined) {
  return {
    name: state?.status === "opened" ? state.name : "",
    nameUnreadable: state?.status === "unreadable",
  };
}

/** How long to wait before the first of `states` is due again, if any will be. */
export function groupNameRetryDelay(
  states: Iterable<GroupNameState | undefined>,
  now: number,
): number | null {
  let retryAt = Number.POSITIVE_INFINITY;
  for (const state of states) {
    if (state?.status === "missed") retryAt = Math.min(retryAt, state.retryAt);
  }
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - now) : null;
}

function attemptsOf(state: GroupNameState | undefined): number {
  return state?.status === "missed" ? state.attempts : 0;
}

/** The number of the next read of the names `keys`, if that misses one too. */
export function nextGroupNameAttempt(
  cache: ReadonlyMap<string, GroupNameState>,
  keys: ReadonlyArray<string>,
): number {
  return 1 + Math.max(0, ...keys.map((key) => attemptsOf(cache.get(key))));
}

interface GroupNameRead {
  readonly key: string;
  readonly load: () => Promise<() => Promise<string>>;
}

/**
 * Reads `names` and keeps what came of each. Those that were missed before come
 * last, and a read that misses several ends there, so that a fault of the server
 * costs no more requests for many groups than for a few.
 *
 * Each of `keySources` may bring a key that was missing; one that a name has used
 * is not there for the next.
 */
export async function readGroupNames(input: {
  readonly cache: Map<string, GroupNameState>;
  readonly keySources: Array<() => Promise<unknown>>;
  readonly keyStates: string;
  readonly names: ReadonlyArray<GroupNameRead>;
}): Promise<void> {
  const { cache, keySources, keyStates } = input;
  const keys = input.names.map(({ key }) => key);
  const attempt = nextGroupNameAttempt(cache, keys);
  const names = [...input.names].sort(
    (left, right) =>
      attemptsOf(cache.get(left.key)) - attemptsOf(cache.get(right.key)),
  );
  const notOpened = (type: "missed" | "postponed" | "refused") =>
    ({ at: Date.now(), attempt, keyStates, type }) as const;
  let misses = 0;
  for (const { key, load } of names) {
    const event: GroupNameEvent =
      misses >= MISSES_PER_READ
        ? notOpened("postponed")
        : await openWithKeySources(load, keySources).then(
            (name): GroupNameEvent => ({ name, type: "opened" }),
            (error: unknown): GroupNameEvent => {
              if (isUnreadable(error)) return { type: "unreadable" };
              return notOpened(isRefused(error) ? "refused" : "missed");
            },
          );
    if (event.type === "missed") misses += 1;
    cache.set(key, nextGroupNameState(cache.get(key), event));
  }
}

async function openWithKeySources(
  load: () => Promise<() => Promise<string>>,
  keySources: Array<() => Promise<unknown>>,
): Promise<string> {
  const open = await load();
  for (;;) {
    try {
      return await open();
    } catch (error: unknown) {
      const bringKey = isUnreadable(error) ? undefined : keySources.shift();
      if (!bringKey) throw error;
      // Its failure is not the group's: the next attempt to open says what is missing.
      await bringKey().catch(() => undefined);
    }
  }
}

function isUnreadable(error: unknown): boolean {
  return hasEngineCode(error, "group_name_unreadable");
}

/** The server does not give the group out, or this device holds a false policy. */
function isRefused(error: unknown): boolean {
  return (
    error instanceof EngineRemoteWorkflowError &&
    (error.errorCode === "false_group_policy" ||
      error.status === 403 ||
      error.status === 404 ||
      error.status === 410)
  );
}
