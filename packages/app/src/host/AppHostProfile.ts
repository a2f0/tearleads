import {
  getRustRuntimeViewModelClient,
  unwrapRustViewModelInvalidArgument,
} from "@tearleads/app-domain/utils/rustViewModels";
import {
  CorePaneRuntimePolicy,
  CorePreferredNavigationMode,
} from "@tearleads/core";
import type {
  NavigationMode,
  ThemeDefinition,
  WindowingAppWindows,
} from "@tearleads/windowing";
import { APP_THEMES, type ThemeId } from "../theme/themes";

export type PaneRuntimePolicy = "shared" | "isolated";

export interface AppHostFeatureFlags {
  /**
   * Derive an identity key pair (signing + encapsulation keys) automatically on
   * boot when none exists, instead of waiting for the user to click "Generate
   * Key Pair". Gated on the local keychain being unlocked and the initial
   * persisted-identity restore having settled, so a returning user's stored
   * identity is restored rather than clobbered by a freshly generated one.
   */
  readonly autoGenerateIdentity: boolean;
  /**
   * Register the current identity automatically as soon as it is registerable
   * (key pair present, root container bootstrapped, not yet registered),
   * provisioning the org and logging the user in without a manual "Register".
   */
  readonly autoRegisterIdentity: boolean;
  readonly explorerPeerSharing: boolean;
  /**
   * Expose manual dataset seeding controls (Continuity and sync-refusal
   * fixtures) in System Monitor without requiring Developer Mode. Demo-only;
   * the regular app keeps seeding behind Developer Mode.
   */
  readonly manualSeeding: boolean;
  readonly panePeerUserIds: boolean;
  /**
   * Offer creation or passphrase recovery on first launch. Creation asks
   * "What should we call you?" before deriving keys and uses the answer for
   * the personal org, roster entry, and self contact. Only applies with
   * {@link autoGenerateIdentity} and {@link autoRegisterIdentity}; the demo
   * names its peers itself.
   */
  readonly promptAccountName: boolean;
  /**
   * Seed friendly peer identities on boot: auto-import the opposite pane's peer
   * as a contact (nicknamed by its peer label), name the self "You" contact and
   * the bootstrapped personal org after the pane's peer label ("Peer 1"/"Peer
   * 2" / "Peer 1's Org"), add each peer to the opposite personal org's roster,
   * and grant Peer 2 read-only access to Peer 1's personal root container.
   * Demo-only sugar so the two-pane demo reads as two named people with live
   * sharing out of the box; the regular app leaves this off and keeps the
   * neutral "Personal Org" / "You" defaults and the manual contact-import flow.
   */
  readonly seedPeerIdentities: boolean;
}

export interface AppHostProfile {
  readonly defaultSplit: boolean;
  readonly features: AppHostFeatureFlags;
  readonly paneRuntimePolicy: PaneRuntimePolicy;
  /**
   * The layout when neither the host nor the user's switch forces one. The
   * demo prefers windows, for its side-by-side peers, wherever the screen can
   * show them; the regular app opens in the routed (iPad / phone) shell.
   */
  readonly preferredNavigationMode: NavigationMode;
  /**
   * The color themes the footer switch cycles, in order. Each needs a token
   * block in @tearleads/ui (see theme/themes.ts).
   */
  readonly themes: readonly ThemeDefinition<ThemeId>[];
  /**
   * The system tray apps this deployment starts on or off, by tray app id,
   * over each app's own default (see tray-apps/registry.ts). The user's own
   * choice in the tray or Settings still wins.
   */
  readonly trayDefaults?: Readonly<Record<string, boolean>> | undefined;
  /** How new windows open in the windowed layout, such as maximized. */
  readonly windows?: WindowingAppWindows | undefined;
}

function decodePaneRuntimePolicy(
  policy: CorePaneRuntimePolicy,
): PaneRuntimePolicy {
  switch (policy) {
    case CorePaneRuntimePolicy.SHARED:
      return "shared";
    case CorePaneRuntimePolicy.ISOLATED:
      return "isolated";
    default:
      throw new Error(
        `@tearleads/core returned unexpected PaneRuntimePolicy: ${String(policy)}`,
      );
  }
}

function decodeNavigationMode(
  mode: CorePreferredNavigationMode,
): NavigationMode {
  switch (mode) {
    case CorePreferredNavigationMode.ROUTED:
      return "routed";
    case CorePreferredNavigationMode.WINDOWED:
      return "windowed";
    default:
      throw new Error(
        `@tearleads/core returned unexpected PreferredNavigationMode: ${String(mode)}`,
      );
  }
}

function loadProfileFromRust(variant: string): AppHostProfile {
  const response = unwrapRustViewModelInvalidArgument(() =>
    getRustRuntimeViewModelClient().resolveAppHostProfile({ variant }),
  );
  const profile: AppHostProfile = {
    defaultSplit: response.defaultSplit,
    features: {
      autoGenerateIdentity: response.autoGenerateIdentity,
      autoRegisterIdentity: response.autoRegisterIdentity,
      explorerPeerSharing: response.explorerPeerSharing,
      manualSeeding: response.manualSeeding,
      panePeerUserIds: response.panePeerUserIds,
      promptAccountName: response.promptAccountName,
      seedPeerIdentities: response.seedPeerIdentities,
    },
    paneRuntimePolicy: decodePaneRuntimePolicy(response.paneRuntimePolicy),
    preferredNavigationMode: decodeNavigationMode(
      response.preferredNavigationMode,
    ),
    themes: APP_THEMES,
    ...(response.windowsMaximized ? { windows: { maximized: true } } : {}),
  };
  return profile;
}

// Registry of named host profiles backed by `tearleads-viewmodels` in
// `@tearleads/core` so variant policy and feature flags have one Rust source.
export const APP_HOST_PROFILES = {
  app: loadProfileFromRust("app"),
  demo: loadProfileFromRust("demo"),
  screenshot: loadProfileFromRust("screenshot"),
} satisfies Record<string, AppHostProfile>;

export const DEFAULT_APP_HOST_PROFILE: AppHostProfile = APP_HOST_PROFILES.app;

/**
 * Resolves a host profile from a variant id (e.g. `BUN_PUBLIC_APP_VARIANT`)
 * through `tearleads-viewmodels`. An unset or empty variant falls back to
 * `app`; an unknown non-empty variant throws.
 */
export function resolveAppHostProfile(
  variant: string | undefined,
): AppHostProfile {
  const response = unwrapRustViewModelInvalidArgument(() =>
    getRustRuntimeViewModelClient().resolveAppHostProfile({
      variant: variant ?? "",
    }),
  );
  switch (response.variantId) {
    case "app":
      return APP_HOST_PROFILES.app;
    case "demo":
      return APP_HOST_PROFILES.demo;
    case "screenshot":
      return APP_HOST_PROFILES.screenshot;
    default:
      throw new Error(
        `@tearleads/core returned unexpected app host variant: ${response.variantId}`,
      );
  }
}
