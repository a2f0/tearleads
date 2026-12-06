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
   * 2" / "Peer 1's Org"). Demo-only sugar so the two-pane demo reads as two
   * named people rather than raw key fingerprints; the regular app leaves this
   * off and keeps the neutral "Personal Org" / "You" defaults and the manual
   * contact-import flow.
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

// Registry of named host profiles. The registry key IS the variant id, so
// adding a product variant is a single entry here — no new package, no union to
// widen, no env branch to extend. Selection happens via resolveAppHostProfile.
export const APP_HOST_PROFILES = {
  app: {
    defaultSplit: false,
    features: {
      autoGenerateIdentity: true,
      autoRegisterIdentity: true,
      explorerPeerSharing: false,
      manualSeeding: false,
      panePeerUserIds: false,
      promptAccountName: true,
      seedPeerIdentities: false,
    },
    paneRuntimePolicy: "shared",
    preferredNavigationMode: "routed",
    themes: APP_THEMES,
  },
  demo: {
    defaultSplit: true,
    features: {
      autoGenerateIdentity: true,
      autoRegisterIdentity: true,
      explorerPeerSharing: true,
      manualSeeding: true,
      panePeerUserIds: true,
      promptAccountName: false,
      seedPeerIdentities: true,
    },
    paneRuntimePolicy: "isolated",
    preferredNavigationMode: "windowed",
    themes: APP_THEMES,
    // The demo shows its two peers side by side in windows, so its tray
    // leaves out the switch to the routed layout until the visitor turns it on.
    trayDefaults: { "navigation-mode": false },
    // Each peer's pane is half the screen, so an app opens filling its pane;
    // restoring a window lays it out at its usual size.
    windows: { maximized: true },
  },
  // The screenshot run imports a fixed identity that the CLI already registered
  // and seeded. Suppress only the automatic registration step, so the throwaway
  // first-boot identity never registers its own account; the Playwright
  // harness logs in once the fixed identity is imported.
  screenshot: {
    defaultSplit: false,
    features: {
      autoGenerateIdentity: true,
      autoRegisterIdentity: false,
      explorerPeerSharing: false,
      manualSeeding: false,
      panePeerUserIds: false,
      promptAccountName: false,
      seedPeerIdentities: false,
    },
    paneRuntimePolicy: "shared",
    preferredNavigationMode: "routed",
    themes: APP_THEMES,
  },
} satisfies Record<string, AppHostProfile>;

type AppHostVariant = keyof typeof APP_HOST_PROFILES;

export const DEFAULT_APP_HOST_PROFILE: AppHostProfile = APP_HOST_PROFILES.app;

function isKnownAppHostVariant(variant: string): variant is AppHostVariant {
  return Object.hasOwn(APP_HOST_PROFILES, variant);
}

/**
 * Resolves a host profile from a variant id (e.g. `BUN_PUBLIC_APP_VARIANT`). An
 * unset variant — `undefined`, or the empty string some bundlers emit for an
 * unset env var — falls back to the default `app` profile; an unknown non-empty
 * variant throws rather than silently degrading, so a misconfigured deploy fails
 * loudly instead of shipping the wrong variant to a domain.
 */
export function resolveAppHostProfile(
  variant: string | undefined,
): AppHostProfile {
  if (variant === undefined || variant === "") {
    return DEFAULT_APP_HOST_PROFILE;
  }
  if (!isKnownAppHostVariant(variant)) {
    throw new Error(`Unknown app host variant: ${variant}`);
  }
  return APP_HOST_PROFILES[variant];
}
