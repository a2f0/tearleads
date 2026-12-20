import type { EngineWorkerLeaderState } from "./engineWorkerLeaderMachine";

/**
 * Why the engine does not serve this tab:
 * - `busy`: another tab holds the database, or is handing it over.
 * - `other-version`: another tab holds it with the engine of another release.
 * - `stopped`: this tab's engine fails each time it starts.
 */
export type EngineWaitReason = "busy" | "other-version" | "stopped";

const ELECTING_NOTICE_DELAY_MS = 250;
/**
 * Failures before the tab reports a stopped engine: starts that failed, and
 * crashes soon after a start.
 */
const FAILURES_BEFORE_NOTICE = 3;

/** What to report in a state; `busy-soon` is `busy` unless it ends at once. */
function engineWaitFor(
  current: EngineWaitReason | null,
  state: EngineWorkerLeaderState,
): EngineWaitReason | "busy-soon" | null {
  // Only an engine that has opened ends this one.
  const stopped = current === "stopped" ? current : null;
  switch (state.status) {
    case "other-engine":
      return "other-version";
    case "follower":
      return state.leaderId === null ? "busy" : null;
    case "electing":
      return current ?? "busy-soon";
    case "leader":
      return stopped;
    case "failed":
      return state.retryAttempt >= FAILURES_BEFORE_NOTICE ? "stopped" : stopped;
    default:
      return null;
  }
}

type Notice =
  | { readonly status: "quiet" }
  | { readonly status: "soon"; readonly timer: ReturnType<typeof setTimeout> }
  | { readonly status: "shown"; readonly reason: EngineWaitReason };

/** Reports each change of {@link engineWaitFor} to the host once. */
export function createEngineWaitNotice(
  report: (reason: EngineWaitReason | null) => void,
) {
  let notice: Notice = { status: "quiet" };
  const reason = () => (notice.status === "shown" ? notice.reason : null);
  const show = (next: EngineWaitReason | null) => {
    if (notice.status === "soon") clearTimeout(notice.timer);
    const previous = reason();
    notice =
      next === null ? { status: "quiet" } : { reason: next, status: "shown" };
    if (previous !== next) report(next);
  };
  return {
    onEngineReady: () => show(null),
    onStateChange: (state: EngineWorkerLeaderState) => {
      const next = engineWaitFor(reason(), state);
      if (next !== "busy-soon") {
        show(next);
      } else if (notice.status === "quiet") {
        notice = {
          status: "soon",
          timer: setTimeout(() => show("busy"), ELECTING_NOTICE_DELAY_MS),
        };
      }
    },
  };
}
