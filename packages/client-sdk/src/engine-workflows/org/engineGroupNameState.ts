import { hasEngineCode } from "../engineErrorCode";

/** What this session knows of the name in one signed state of a group. */
export type GroupNameState =
  | { readonly name: string; readonly status: "opened" }
  /** The engine had the key, and the name still did not open. */
  | { readonly status: "unreadable" }
  /** A key or an answer was missing, which may change at any time. */
  | {
      readonly attempts: number;
      readonly keyStates: string;
      readonly retryAt: number;
      readonly status: "missed";
    };

export type GroupNameEvent =
  | { readonly name: string; readonly type: "opened" }
  | { readonly type: "refused" }
  | {
      readonly at: number;
      readonly keyStates: string;
      readonly type: "missed";
    };

const FIRST_RETRY_MS = 1_000;
const LONGEST_RETRY_MS = 60_000;

export function nextGroupNameState(
  state: GroupNameState | undefined,
  event: GroupNameEvent,
): GroupNameState {
  if (event.type === "opened") return { name: event.name, status: "opened" };
  if (state && state.status !== "missed") return state;
  if (event.type === "refused") return { status: "unreadable" };
  const attempts = (state?.attempts ?? 0) + 1;
  const wait = Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (attempts - 1));
  return {
    attempts,
    keyStates: event.keyStates,
    retryAt: event.at + wait,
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

/** How long to wait before the first of `states` is due again, if any was missed. */
export function groupNameRetryDelay(
  states: Iterable<GroupNameState | undefined>,
  now: number,
): number | null {
  let delay: number | null = null;
  for (const state of states) {
    if (state?.status !== "missed") continue;
    const wait = Math.max(0, state.retryAt - now);
    delay = delay === null ? wait : Math.min(delay, wait);
  }
  return delay;
}

/**
 * Reads one name and keeps what came of it. Each of `keySources` may bring a key
 * that was missing; one that a name has used is not there for the next.
 */
export async function readGroupName(input: {
  readonly cache: Map<string, GroupNameState>;
  readonly key: string;
  readonly keySources: Array<() => Promise<unknown>>;
  readonly keyStates: string;
  readonly load: () => Promise<() => Promise<string>>;
}): Promise<GroupNameState> {
  const { cache, key, keySources, keyStates, load } = input;
  const event = await openWithKeySources(load, keySources).then(
    (name): GroupNameEvent => ({ name, type: "opened" }),
    (error: unknown): GroupNameEvent =>
      isUnreadable(error)
        ? { type: "refused" }
        : { at: Date.now(), keyStates, type: "missed" },
  );
  const state = nextGroupNameState(cache.get(key), event);
  cache.set(key, state);
  return state;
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
      await bringKey();
    }
  }
}

function isUnreadable(error: unknown): boolean {
  return hasEngineCode(error, "group_name_unreadable");
}
