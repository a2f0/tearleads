import type { ConnectionStatus, ConnectionType } from "@capacitor/network";

export type NetworkPathState =
  | { readonly status: "unknown" }
  | { readonly status: "offline" }
  | {
      readonly connectionType: ConnectionType;
      readonly status: "online";
      readonly validated: boolean;
    };

type NetworkPathEvent =
  | { readonly connection: ConnectionStatus; readonly type: "seeded" }
  | { readonly connection: ConnectionStatus; readonly type: "changed" };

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
  if (!connection.connected && connection.connectionType === "none") {
    return { status: "offline" };
  }
  return {
    connectionType: connection.connectionType,
    status: "online",
    validated: connection.connected,
  };
}

/**
 * Tracks the active native network path so repeated Android
 * `ConnectivityCallback.onCapabilitiesChanged` broadcasts (RSSI, link-speed,
 * or unchanged capability updates) do not tear down healthy sync connections.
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
  if (state.status === "unknown" || next.status === "offline") {
    return { emitPathChanged: false, state: next };
  }
  if (state.status === "offline") {
    return { emitPathChanged: true, state: next };
  }
  const transportChanged = state.connectionType !== next.connectionType;
  const becameValidated = !state.validated && next.validated;
  return {
    emitPathChanged: transportChanged || becameValidated,
    state: next,
  };
}
