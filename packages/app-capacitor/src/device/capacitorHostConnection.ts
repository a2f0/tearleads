import { App } from "@capacitor/app";
import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import { type ConnectionStatus, Network } from "@capacitor/network";
import type {
  HostConnectionEvent,
  SubscribeHostConnectionFn,
} from "app/host/AppHostConfig";
import {
  INITIAL_NETWORK_PATH_STATE,
  isCapacitorNetworkConnected,
  type NetworkPathEvent,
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
 * On Android, `@capacitor/network` broadcasts `networkStatusChange` on every
 * `ConnectivityCallback.onCapabilitiesChanged` update (including RSSI and
 * bandwidth changes) with an identical `{ connected, connectionType }` payload,
 * so Android deduplicates unchanged paths through
 * {@link transitionNetworkPathState} (trading same-transport AP/VPN refreshes
 * for avoiding continuous reconnect storms, and accepting at most one refresh
 * when cold-start Android internet validation completes). On iOS,
 * `@capacitor/network`'s `Reachability` observer only fires on reachability
 * transitions, so every reachable change refreshes. Offline transitions are
 * ignored on both platforms because the network status source already takes
 * sync offline.
 */
export const subscribeCapacitorHostConnection: SubscribeHostConnectionFn = (
  listener,
) => {
  let subscribed = true;
  const deduplicateSamePath = Capacitor.getPlatform() === "android";
  let pathState: NetworkPathState = INITIAL_NETWORK_PATH_STATE;
  const report = (event: HostConnectionEvent) => () => {
    if (subscribed) {
      listener(event);
    }
  };
  const applyAndroidNetworkEvent = (event: NetworkPathEvent) => {
    if (!subscribed) {
      return;
    }
    const transition = transitionNetworkPathState(pathState, event);
    pathState = transition.state;
    if (transition.emitPathChanged) {
      listener("path-changed");
    }
  };
  const handleNetworkStatusChange = (connection: ConnectionStatus) => {
    if (!subscribed) {
      return;
    }
    if (deduplicateSamePath) {
      applyAndroidNetworkEvent({ connection, type: "changed" });
      return;
    }
    if (isCapacitorNetworkConnected(connection)) {
      listener("path-changed");
    }
  };
  if (deduplicateSamePath) {
    void Network.getStatus()
      .then((connection) =>
        applyAndroidNetworkEvent({ connection, type: "seeded" }),
      )
      .catch(() => {});
  }
  const handlePromises: Array<Promise<PluginListenerHandle>> = [
    App.addListener("pause", report("suspended")),
    App.addListener("resume", report("resumed")),
    Network.addListener("networkStatusChange", handleNetworkStatusChange),
  ];

  return () => {
    subscribed = false;
    for (const handlePromise of handlePromises) {
      void handlePromise.then((handle) => handle.remove()).catch(() => {});
    }
  };
};
