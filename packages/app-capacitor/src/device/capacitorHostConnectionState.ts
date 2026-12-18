import type { ConnectionStatus, ConnectionType } from "@capacitor/network";

// @capacitor/network derives `connected` from NET_CAPABILITY_VALIDATED — Android's
// active internet-validation probe — so it reports false on networks Android has
// not validated (captive portals, some VPN / corporate / regional networks) and
// during the window before validation completes at cold start, even while the
// device has a working connection. Treat any active network
// (connectionType !== "none", set from the transport regardless of validation)
// as connected; a network with no real internet surfaces later as a sync
// failure rather than a false offline state.
export function isCapacitorNetworkConnected(status: ConnectionStatus): boolean {
  return status.connected || status.connectionType !== "none";
}

export type NetworkPathState =
  | { readonly status: "unknown" }
  | { readonly status: "offline" }
  | {
      readonly connectionType: ConnectionType;
      readonly status: "online";
      readonly validated: boolean;
    };

export interface NetworkPathEvent {
  readonly connection: ConnectionStatus;
  readonly type: "changed" | "seeded";
}

interface NetworkPathTransition {
  readonly emitPathChanged: boolean;
  readonly state: NetworkPathState;
}

export const INITIAL_NETWORK_PATH_STATE: NetworkPathState = {
  status: "unknown",
};

function toNetworkPathState(
  connection: ConnectionStatus,
): Exclude<NetworkPathState, { readonly status: "unknown" }> {
  if (!isCapacitorNetworkConnected(connection)) {
    return { status: "offline" };
  }
  return {
    connectionType: connection.connectionType,
    status: "online",
    validated: connection.connected,
  };
}

/**
 * Tracks the active Android network path so repeated
 * `ConnectivityCallback.onCapabilitiesChanged` broadcasts (RSSI, link-speed,
 * or unchanged capability updates) do not tear down healthy sync connections.
 *
 * When a live `changed` event arrives before the initial `getStatus()` seed
 * resolves (or after `getStatus()` fails), this fails open and emits once on a
 * reachable path so an early transport handoff is never missed, while still
 * deduplicating all subsequent identical broadcasts.
 */
export function transitionNetworkPathState(
  state: NetworkPathState,
  event: NetworkPathEvent,
): NetworkPathTransition {
  const next = toNetworkPathState(event.connection);
  if (event.type === "seeded") {
    // Keep live state when a change event arrives before getStatus() resolves.
    return state.status === "unknown"
      ? { emitPathChanged: false, state: next }
      : { emitPathChanged: false, state };
  }
  if (next.status === "offline") {
    return { emitPathChanged: false, state: next };
  }
  if (state.status === "unknown" || state.status === "offline") {
    return { emitPathChanged: true, state: next };
  }
  const transportChanged = state.connectionType !== next.connectionType;
  const becameValidated = !state.validated && next.validated;
  return {
    emitPathChanged: transportChanged || becameValidated,
    state: next,
  };
}
