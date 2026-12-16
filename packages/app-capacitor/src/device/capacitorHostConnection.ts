import { App } from "@capacitor/app";
import type { PluginListenerHandle } from "@capacitor/core";
import { Network } from "@capacitor/network";
import type {
  HostConnectionEvent,
  SubscribeHostConnectionFn,
} from "app/host/AppHostConfig";

/**
 * Reports the native boundaries past which a connection cannot be trusted.
 * Android refuses a background app's requests and drops its socket while still
 * reporting the device online, so only `pause` says when to stop. A resume or a
 * network-path change can leave WKWebView holding an `OPEN` socket whose TCP
 * path is gone; Wi-Fi to cellular may not change the app's online boolean.
 */
export const subscribeCapacitorHostConnection: SubscribeHostConnectionFn = (
  listener,
) => {
  let subscribed = true;
  const report = (event: HostConnectionEvent) => () => {
    if (subscribed) {
      listener(event);
    }
  };
  const handlePromises: Array<Promise<PluginListenerHandle>> = [
    App.addListener("pause", report("suspended")),
    App.addListener("resume", report("resumed")),
    Network.addListener("networkStatusChange", report("path-changed")),
  ];

  return () => {
    subscribed = false;
    for (const handlePromise of handlePromises) {
      void handlePromise.then((handle) => handle.remove()).catch(() => {});
    }
  };
};
