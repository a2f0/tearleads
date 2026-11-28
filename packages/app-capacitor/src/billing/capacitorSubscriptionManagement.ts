import { Capacitor } from "@capacitor/core";
import type { OpenSubscriptionManagementFn } from "app/host/AppHostConfig";

interface NativeSubscriptionManagementPlugin {
  show(): Promise<void>;
}

interface SubscriptionManagementDeps {
  readonly getPlatform: () => string;
  readonly openUrl: (url: string) => void;
  readonly showNative: () => Promise<void>;
}

let nativeSubscriptionManagement:
  | NativeSubscriptionManagementPlugin
  | undefined;

function showNativeSubscriptionManagement(): Promise<void> {
  nativeSubscriptionManagement ??=
    Capacitor.registerPlugin<NativeSubscriptionManagementPlugin>(
      "SubscriptionManagement",
    );
  return nativeSubscriptionManagement.show();
}

function isAppleSubscriptionManagementUrl(value: string): boolean {
  try {
    const url = new URL(value);
    // Walk the suffix to avoid regex backtracking on long internal slash runs.
    const pathname = url.pathname;
    let end = pathname.length;
    while (end > 0 && pathname[end - 1] === "/") {
      end -= 1;
    }
    return (
      url.protocol === "https:" &&
      url.hostname === "apps.apple.com" &&
      /^\/(?:[a-z]{2}\/)?account\/subscriptions$/iu.test(pathname.slice(0, end))
    );
  } catch {
    return false;
  }
}

function isSafeExternalHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Opens Apple subscriptions with StoreKit on iOS, using the account selected
 * by the device's current StoreKit configuration. Non-Apple provider links
 * retain Capacitor's existing system URL handoff so an org purchased on another
 * platform stays manageable.
 */
export function createCapacitorSubscriptionManagement(
  deps: SubscriptionManagementDeps,
): OpenSubscriptionManagementFn {
  return async (managementUrl) => {
    if (!isSafeExternalHttpsUrl(managementUrl)) {
      throw new Error("Invalid subscription management URL");
    }
    if (
      deps.getPlatform() === "ios" &&
      isAppleSubscriptionManagementUrl(managementUrl)
    ) {
      await deps.showNative();
      return "native-closed";
    }
    deps.openUrl(managementUrl);
    return "external-opened";
  };
}

export const openCapacitorSubscriptionManagement =
  createCapacitorSubscriptionManagement({
    getPlatform: () => Capacitor.getPlatform(),
    openUrl: (url) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    showNative: showNativeSubscriptionManagement,
  });
