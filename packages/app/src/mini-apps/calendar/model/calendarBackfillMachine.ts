export type CalendarBackfillState =
  | { readonly status: "idle" }
  | {
      readonly indexedCount: number;
      readonly status: "indexing";
      readonly totalCount: number;
    }
  | { readonly indexedCount: number; readonly status: "ready" }
  | { readonly message: string; readonly status: "error" };

export type CalendarBackfillEvent =
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "complete";
    }
  | { readonly message: string; readonly type: "fail" }
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "progress";
    }
  | { readonly type: "reset" };

export const INITIAL_CALENDAR_BACKFILL_STATE: CalendarBackfillState = {
  status: "idle",
};

export function transitionCalendarBackfillState(
  state: CalendarBackfillState,
  event: CalendarBackfillEvent,
): CalendarBackfillState {
  switch (event.type) {
    case "reset":
      return state.status === "idle" ? state : INITIAL_CALENDAR_BACKFILL_STATE;
    case "progress":
      if (event.totalCount <= event.indexedCount) {
        return { indexedCount: event.indexedCount, status: "ready" };
      }
      return {
        indexedCount: event.indexedCount,
        status: "indexing",
        totalCount: event.totalCount,
      };
    case "complete":
      return { indexedCount: event.indexedCount, status: "ready" };
    case "fail":
      return { message: event.message, status: "error" };
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar backfill event ${String(unreachable)}`);
    }
  }
}
