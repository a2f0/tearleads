/**
 * Shared with Me's manual Refresh: idle, one refresh running, or the last
 * refresh failed. Each run carries a request tag so only the current run can
 * settle the machine; a cancelled run or a run from a previous identity scope
 * is ignored when it finally settles. A run interrupted by the database going
 * away reports nothing, as there is nothing the user can do about it here.
 *
 * | state       | event       | next                     |
 * | ----------- | ----------- | ------------------------ |
 * | any         | reset       | idle                     |
 * | idle        | started     | refreshing(request)      |
 * | failed      | started     | refreshing(request)      |
 * | refreshing  | succeeded   | idle (current only)      |
 * | refreshing  | interrupted | idle (current only)      |
 * | refreshing  | cancelled   | idle (current only)      |
 * | refreshing  | failed      | failed (current only)    |
 * | refreshing  | started     | ignored: one run at once |
 * | idle/failed | settled     | ignored: stale run       |
 */
export type SharedWithMeRefreshState =
  | { readonly status: "idle" }
  | { readonly status: "refreshing"; readonly request: object }
  | { readonly status: "failed"; readonly message: string };

export type SharedWithMeRefreshEvent =
  | { readonly type: "started"; readonly request: object }
  | { readonly type: "succeeded"; readonly request: object }
  | { readonly type: "interrupted"; readonly request: object }
  | {
      readonly type: "failed";
      readonly message: string;
      readonly request: object;
    }
  | { readonly type: "cancelled"; readonly request: object }
  | { readonly type: "reset" };

export const IDLE_SHARED_WITH_ME_REFRESH: SharedWithMeRefreshState = {
  status: "idle",
};

export function transitionSharedWithMeRefresh(
  state: SharedWithMeRefreshState,
  event: SharedWithMeRefreshEvent,
): SharedWithMeRefreshState {
  if (event.type === "reset") {
    return state.status === "idle" ? state : IDLE_SHARED_WITH_ME_REFRESH;
  }
  if (event.type === "started") {
    return state.status === "refreshing"
      ? state
      : { request: event.request, status: "refreshing" };
  }
  if (state.status !== "refreshing" || state.request !== event.request) {
    return state;
  }
  switch (event.type) {
    case "succeeded":
    case "interrupted":
    case "cancelled":
      return IDLE_SHARED_WITH_ME_REFRESH;
    case "failed":
      return { message: event.message, status: "failed" };
    default:
      return assertNever(event);
  }
}

function assertNever(value: never): never {
  throw new Error(
    `Unhandled Shared with Me refresh event: ${JSON.stringify(value)}`,
  );
}
