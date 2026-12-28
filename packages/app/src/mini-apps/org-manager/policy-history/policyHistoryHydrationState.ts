/**
 * Closed hydration state for an already-rendered organization policy history
 * page:
 * - `"loading"`: an online foreground catch-up is actively in flight and may
 *   still hydrate missing or pending group details.
 * - `"ready"`: every loaded entry has resolved group details (no `null`
 *   `groupChanges` and no `"pending"` group markers).
 * - `"unavailable"`: online catch-up settled (or no catch-up is running) while
 *   some group details remain missing or unhydrated.
 * - `"offline"`: the client is offline while some group details remain missing
 *   or unhydrated.
 */
export type PolicyHistoryHydrationStatus =
  "loading" | "ready" | "unavailable" | "offline";

export type PolicyHistoryHydrationEvent =
  | { readonly online: boolean; readonly type: "reset" }
  | { readonly online: boolean; readonly type: "refresh_started" }
  | {
      readonly complete: boolean;
      readonly online: boolean;
      readonly type: "page_updated";
    }
  | {
      readonly complete: boolean;
      readonly online: boolean;
      readonly type: "refresh_settled";
    }
  | { readonly online: boolean; readonly type: "connectivity_changed" };

function settledHydrationStatus(
  complete: boolean,
  online: boolean,
): PolicyHistoryHydrationStatus {
  if (complete) {
    return "ready";
  }
  return online ? "unavailable" : "offline";
}

function pageUpdatedHydrationStatus(
  status: PolicyHistoryHydrationStatus,
  complete: boolean,
  online: boolean,
): PolicyHistoryHydrationStatus {
  if (online && status === "loading") {
    return "loading";
  }
  return settledHydrationStatus(complete, online);
}

function connectivityHydrationStatus(
  status: PolicyHistoryHydrationStatus,
  online: boolean,
): PolicyHistoryHydrationStatus {
  if (status === "ready") {
    return "ready";
  }
  if (!online) {
    return "offline";
  }
  return status === "offline" ? "unavailable" : status;
}

export function transitionPolicyHistoryHydration(
  status: PolicyHistoryHydrationStatus,
  event: PolicyHistoryHydrationEvent,
): PolicyHistoryHydrationStatus {
  switch (event.type) {
    case "reset":
      return event.online ? "unavailable" : "offline";
    case "refresh_started":
      return event.online ? "loading" : "offline";
    case "page_updated":
      return pageUpdatedHydrationStatus(status, event.complete, event.online);
    case "refresh_settled":
      return settledHydrationStatus(event.complete, event.online);
    case "connectivity_changed":
      return connectivityHydrationStatus(status, event.online);
  }
}
