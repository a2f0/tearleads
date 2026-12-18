import { App } from "@capacitor/app";
import type { PluginListenerHandle } from "@capacitor/core";
import { type ConnectionStatus, Network } from "@capacitor/network";
import type {
  HostConnectionEvent,
  SubscribeHostConnectionFn,
} from "app/host/AppHostConfig";
import {
  INITIAL_NETWORK_PATH_STATE,
  type NetworkPathState,
  transitionNetworkPathState,
} from "./capacitorHostConnectionState";

/**
 * Reports the native boundaries past which a connection cannot be trusted.
 * Android refuses a background app's requests and drops its socket while still
 * reporting the device online, so only `pause` says when to stop. A resume or a
 * network-path change can leave WKWebView holding an `OPEN` socket whose TCP
 * path is gone; Wi-Fi to cellular may not change the app's online boolean.
 *
 * `@capacitor/network` on Android broadcasts `networkStatusChange` on every
 * `onCapabilitiesChanged` callback (including RSSI and bandwidth changes) with
 * an identical payload, so network status updates are deduplicated through
 * {@link transitionNetworkPathState} before emitting `path-changed`.
 */
export const subscribeCapacitorHostConnection: SubscribeHostConnectionFn = (
  listener,
) => {
  let subscribed = true;
  let pathState: NetworkPathState = INITIAL_NETWORK_PATH_STATE;
  const report = (event: HostConnectionEvent) => () => {
    if (subscribed) {
      listener(event);
    }
  };
  const applyNetworkStatus = (
    type: "changed" | "seeded",
    connection: ConnectionStatus,
  ) => {
    if (!subscribed) {
      return;
    }
    const transition = transitionNetworkPathState(pathState, {
      connection,
      type,
    });
    pathState = transition.state;
    if (transition.emitPathChanged) {
      listener("path-changed");
    }
  };
  void Network.getStatus()
    .then((status) => applyNetworkStatus("seeded", status))
    .catch(() => {});
  const handlePromises: Array<Promise<PluginListenerHandle>> = [
    App.addListener("pause", report("suspended")),
    App.addListener("resume", report("resumed")),
    Network.addListener("networkStatusChange", (status) =>
      applyNetworkStatus("changed", status),
    ),
  ];

  return () => {
    subscribed = false;
    for (const handlePromise of handlePromises) {
      void handlePromise.then((handle) => handle.remove()).catch(() => {});
    }
  };
};
