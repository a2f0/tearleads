export interface NavigationHistoryCursor {
  entries: number;
  index: number;
}

export interface NavigationHistoryEntry {
  cursor: NavigationHistoryCursor;
  entryKey: string;
}

export interface NavigationHistoryAvailability {
  canGoBack: boolean;
  canGoForward: boolean;
}

export const DEFAULT_NAVIGATION_HISTORY_CURSOR = {
  entries: 1,
  index: 0,
} satisfies NavigationHistoryCursor;

const NAVIGATION_HISTORY_STATE_KEY = "__tearleadsAppNavigation";
const NAVIGATION_HISTORY_ENTRY_KEY = "__tearleadsAppNavigationEntryKey";

function createEntryKeyPrefix(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const entryKeyPrefix = createEntryKeyPrefix();
let nextEntryKeySequence = 0;

export function createNavigationHistoryEntryKey(): string {
  nextEntryKeySequence += 1;
  return `${entryKeyPrefix}:${nextEntryKeySequence}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidHistoryCursor(
  value: unknown,
): value is NavigationHistoryCursor {
  if (!isRecord(value)) {
    return false;
  }

  const { entries, index } = value;
  return (
    Number.isInteger(entries) &&
    Number.isInteger(index) &&
    typeof entries === "number" &&
    typeof index === "number" &&
    entries > 0 &&
    index >= 0 &&
    index < entries
  );
}

export function getNavigationHistoryAvailability({
  entries,
  index,
}: NavigationHistoryCursor): NavigationHistoryAvailability {
  return {
    canGoBack: index > 0,
    canGoForward: index < entries - 1,
  };
}

export function readNavigationHistoryCursor(
  state: unknown,
): NavigationHistoryCursor | null {
  if (!isRecord(state)) {
    return null;
  }

  const cursor = state[NAVIGATION_HISTORY_STATE_KEY];
  return isValidHistoryCursor(cursor) ? cursor : null;
}

export function readNavigationHistoryEntryKey(state: unknown): string | null {
  if (!isRecord(state)) {
    return null;
  }

  const entryKey = state[NAVIGATION_HISTORY_ENTRY_KEY];
  return typeof entryKey === "string" && entryKey.length > 0 ? entryKey : null;
}

export function createNavigationHistoryState(
  currentState: unknown,
  cursor: NavigationHistoryCursor,
  entryKey?: string,
): Record<string, unknown> {
  return {
    ...(isRecord(currentState) ? currentState : {}),
    [NAVIGATION_HISTORY_STATE_KEY]: cursor,
    ...(entryKey === undefined
      ? {}
      : { [NAVIGATION_HISTORY_ENTRY_KEY]: entryKey }),
  };
}

export function getNextNavigationHistoryCursor({
  index,
}: NavigationHistoryCursor): NavigationHistoryCursor {
  const nextIndex = index + 1;
  return {
    entries: nextIndex + 1,
    index: nextIndex,
  };
}
