import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { handlePaneNavigationKeyDown } from "../keyboard/paneNavigation";
import {
  useLauncherNavigationActions,
  useLauncherNavigationState,
} from "../launcher/LauncherNavigationProvider";
import {
  type LauncherDefinition,
  resolveLauncherHomeAppId,
  resolveLauncherOrder,
} from "../launcher/launcherDefinition";
import type { MiniAppBoundary } from "../launcher/MiniAppWindow";
import {
  type RoutedLayoutTier,
  useRoutedLayoutTier,
} from "../launcher/useRoutedLayoutTier";
import { useOptionalStartMenuPreferences } from "../menu/StartMenuPreferencesProvider";
import {
  useWindowBackActionValue,
  WindowMenuProvider,
} from "../window/WindowMenuContext";
import {
  hasWindowSidebar,
  useWindowSidebar,
  WindowSidebarProvider,
} from "../window/WindowSidebarContext";
import { WindowStatusBarProvider } from "../window/WindowStatusBarContext";
import "./RoutedPane.css";
import { classNames } from "./classNames";
import {
  type LauncherPlacement,
  loadLauncherPlacement,
  saveLauncherPlacement,
} from "./launcherPlacement";
import { RoutedPaneAppBar } from "./RoutedPaneAppBar";
import { RoutedPaneMain } from "./RoutedPaneMain";
import { RoutedPaneNav } from "./RoutedPaneNav";
import { RoutedPaneSidebar } from "./RoutedPaneSidebar";
import { RoutedPaneStatusBar } from "./RoutedPaneStatusBar";
import { RoutedPaneTaskBar } from "./RoutedPaneTaskBar";
import {
  type SubscribeKeyboardVisibility,
  useMobileKeyboardVisible,
} from "./useMobileKeyboardVisible";
import { invertBoolean, useRoutedPaneOverlays } from "./useRoutedPaneOverlays";

const DEFAULT_LAUNCHER_PLACEMENT_STORAGE_KEY = "windowing.launcherPlacement";

function PassThroughBoundary({ children }: { children?: ReactNode }) {
  return children;
}

/**
 * Whether a freshly mounted routed mini-app shows its sidebar.
 *
 * On mobile the sidebar is a dismissable overlay (dialog + scrim), so it must
 * never open on its own when an app loads — it starts collapsed and the user
 * reveals it from the app bar. The tablet rail honours each app's configured
 * {@link MiniAppDefinition.initialShowSidebar} default (defaulting to shown).
 */
export function initialRoutedSidebarExpanded(
  definition: LauncherDefinition,
  tier: RoutedLayoutTier,
  activeAppId: string,
): boolean {
  if (tier === "mobile") {
    return false;
  }

  return definition.apps[activeAppId]?.initialShowSidebar ?? true;
}

export interface RoutedPaneProps {
  /**
   * Wraps the active mini-app, such as an error boundary that fails inside the
   * app rather than the shell.
   */
  AppBoundary?: MiniAppBoundary | undefined;
  /**
   * The apps the launcher offers, in order, such as the definition's order less
   * the apps the session may not see. Defaults to the definition's order.
   */
  appIds?: ReadonlyArray<string> | undefined;
  /** Extra classes for the shell root (for example, host grid placement). */
  className?: string | undefined;
  /** Rides above the active app in the content pane. */
  contentTop?: ReactNode;
  /** Hides the shell while keeping its subtree and state mounted. */
  hidden?: boolean | undefined;
  /**
   * Fixes the tablet tier's launcher placement (for example, `"bottom"` in a
   * split view where a side rail would crowd each pane). When set, the shell
   * hides the side/bottom placement toggle and leaves localStorage untouched.
   */
  launcherPlacement?: LauncherPlacement | undefined;
  /**
   * Where the tablet tier's launcher placement persists in localStorage.
   * Defaults to `windowing.launcherPlacement`.
   */
  launcherPlacementStorageKey?: string | undefined;
  /**
   * The taskbar's menu button, centered: the product's logo, which opens the
   * launcher sheet, or the rail on the tablet tier in side mode.
   */
  menuIcon: ReactNode;
  /** Offer Start menu settings from the taskbar menu button. */
  onOpenStartMenuSettings?: (() => void) | undefined;
  /**
   * A strip in its own row directly above the taskbar, such as a deployment
   * warning. It is told whether the phone's software keyboard is open, while
   * the taskbar itself hides.
   */
  renderAboveTaskbar?:
    | ((state: { keyboardVisible: boolean }) => ReactNode)
    | undefined;
  /**
   * Native keyboard state for a WebView that resizes its viewport above the
   * software keyboard (hiding the shrink from `visualViewport`). When set, the
   * raised launcher sheet sizes to the resized pane via CSS instead of applying
   * `visualViewport` insets.
   */
  subscribeKeyboardVisibility?: SubscribeKeyboardVisibility | undefined;
  /** The taskbar's start-aligned slot, such as a pane label or switcher. */
  taskbarStart?: ReactNode;
  /** The taskbar's end-aligned tray, such as the windowed/routed switch. */
  taskbarTray?: ReactNode;
}

interface RoutedPaneSurfaceProps
  extends Omit<
    RoutedPaneProps,
    | "AppBoundary"
    | "appIds"
    | "launcherPlacement"
    | "launcherPlacementStorageKey"
  > {
  AppBoundary: MiniAppBoundary;
  activeAppId: string;
  allowLauncherPlacementToggle: boolean;
  appIds: ReadonlyArray<string>;
  launcherPlacement: LauncherPlacement;
  navPanelId: string;
  navigationRailExpanded: boolean;
  onToggleLauncherPlacement: (wasOpen: boolean) => void;
  onToggleNavigationRail: () => void;
  sheetId: string;
  sidebarId: string;
  tier: RoutedLayoutTier;
}

function useRoutedPaneKeyDown(surfaceRef: RefObject<HTMLElement | null>) {
  const { history } = useLauncherNavigationState();
  const { goBack, goForward } = useLauncherNavigationActions();
  const backAction = useWindowBackActionValue();
  return useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      handlePaneNavigationKeyDown(event, {
        canGoBack: backAction ? !backAction.disabled : history.canGoBack,
        canGoForward: history.canGoForward,
        onGoBack: backAction?.onClick ?? goBack,
        onGoForward: goForward,
        root: surfaceRef.current,
      });
    },
    [
      backAction,
      goBack,
      goForward,
      history.canGoBack,
      history.canGoForward,
      surfaceRef,
    ],
  );
}

function RoutedPaneFooter({
  mobileKeyboardVisible,
  overlays,
  props,
}: {
  mobileKeyboardVisible: boolean;
  overlays: ReturnType<typeof useRoutedPaneOverlays>;
  props: RoutedPaneSurfaceProps;
}) {
  const { onOpenStartMenuSettings } = props;
  return (
    <>
      {props.renderAboveTaskbar && (
        <div className="routed-pane-above-taskbar">
          {props.renderAboveTaskbar({ keyboardVisible: mobileKeyboardVisible })}
        </div>
      )}
      <RoutedPaneTaskBar
        drawerOpen={overlays.drawerOpen}
        hidden={mobileKeyboardVisible}
        launcherPlacement={props.launcherPlacement}
        menuButtonRef={overlays.menuButtonRef}
        menuIcon={props.menuIcon}
        navPanelId={props.navPanelId}
        onOpenStartMenuSettings={
          onOpenStartMenuSettings &&
          (() => {
            overlays.closeDrawer();
            onOpenStartMenuSettings();
          })
        }
        onToggleDrawer={overlays.toggleDrawer}
        onToggleRail={props.onToggleNavigationRail}
        railExpanded={props.navigationRailExpanded}
        sheetId={props.sheetId}
        start={props.taskbarStart}
        tier={props.tier}
        tray={props.taskbarTray}
      />
    </>
  );
}

function RoutedPaneChrome({
  hasSidebar,
  keyboardResizesViewport,
  keyboardVisible,
  overlays,
  props,
  sidebar,
  sidebarVisible,
}: {
  hasSidebar: boolean;
  keyboardResizesViewport: boolean;
  keyboardVisible: boolean;
  overlays: ReturnType<typeof useRoutedPaneOverlays>;
  props: RoutedPaneSurfaceProps;
  sidebar: ReactNode;
  sidebarVisible: boolean;
}) {
  const { activeAppId, launcherPlacement, navigationRailExpanded, tier } =
    props;
  return (
    <>
      <RoutedPaneAppBar
        activeAppId={activeAppId}
        hasSidebar={hasSidebar}
        onToggleSidebar={overlays.toggleSidebar}
        sidebarButtonRef={overlays.sidebarButtonRef}
        sidebarExpanded={overlays.sidebarExpanded}
        sidebarId={props.sidebarId}
        tier={tier}
      />
      <RoutedPaneNav
        activeAppId={activeAppId}
        allowLauncherPlacementToggle={props.allowLauncherPlacementToggle}
        appIds={props.appIds}
        drawerOpen={overlays.drawerOpen}
        keyboardResizesViewport={keyboardResizesViewport}
        keyboardVisible={keyboardVisible}
        launcherPlacement={launcherPlacement}
        navPanelId={props.navPanelId}
        onCloseDrawer={overlays.dismissDrawer}
        onNavigateRail={overlays.closeDrawer}
        onToggleLauncherPlacement={overlays.moveLauncher}
        onToggleRail={props.onToggleNavigationRail}
        railExpanded={navigationRailExpanded}
        sheetId={props.sheetId}
        tier={tier}
      />
      {sidebarVisible && (
        <RoutedPaneSidebar
          id={props.sidebarId}
          onClose={
            tier === "mobile" ? overlays.dismissSidebar : overlays.closeSidebar
          }
          tier={tier}
        >
          {sidebar}
        </RoutedPaneSidebar>
      )}
    </>
  );
}

function RoutedPaneSurface(props: RoutedPaneSurfaceProps) {
  const { activeAppId, launcherPlacement, navigationRailExpanded, tier } =
    props;
  const { definition } = useLauncherNavigationState();
  const surfaceRef = useRef<HTMLElement>(null);
  const { sidebar } = useWindowSidebar();
  const hasSidebar = hasWindowSidebar(sidebar);
  const overlays = useRoutedPaneOverlays({
    hasSidebar,
    initialSidebarExpanded: () =>
      initialRoutedSidebarExpanded(definition, tier, activeAppId),
    launcherPlacement,
    navigationRailExpanded,
    onToggleLauncherPlacement: props.onToggleLauncherPlacement,
    surfaceRef,
    tier,
  });
  // The launcher sheet rises above the keyboard on either tier, so track the
  // keyboard wherever the sheet can open (a native subscription reports only
  // changes, not a keyboard already up); only the phone hides its taskbar.
  const keyboardVisible = useMobileKeyboardVisible(
    !props.hidden && (tier === "mobile" || launcherPlacement === "bottom"),
    props.subscribeKeyboardVisibility,
  );
  // A host that supplies `subscribeKeyboardVisibility` already resizes its
  // WebView for the keyboard (see RoutedPaneProps), so the sheet fills the
  // resized pane via CSS instead of measuring `visualViewport` against it.
  const keyboardResizesViewport =
    props.subscribeKeyboardVisibility !== undefined;
  const mobileKeyboardVisible = tier === "mobile" && keyboardVisible;
  const sidebarVisible = hasSidebar && overlays.sidebarExpanded;
  const handleKeyDown = useRoutedPaneKeyDown(surfaceRef);

  return (
    <section
      className={classNames(
        "routed-pane",
        `routed-pane--${tier}`,
        props.className,
      )}
      data-keyboard={mobileKeyboardVisible ? "open" : "closed"}
      data-keyboard-pane-host="true"
      data-launcher-placement={launcherPlacement}
      data-sidebar={sidebarVisible ? "open" : "closed"}
      hidden={props.hidden}
      onKeyDown={handleKeyDown}
      ref={surfaceRef}
      role="application"
    >
      <RoutedPaneChrome
        hasSidebar={hasSidebar}
        keyboardResizesViewport={keyboardResizesViewport}
        keyboardVisible={keyboardVisible}
        overlays={overlays}
        props={props}
        sidebar={sidebar}
        sidebarVisible={sidebarVisible}
      />
      <RoutedPaneMain
        activeAppId={activeAppId}
        AppBoundary={props.AppBoundary}
        contentTop={props.contentTop}
        tier={tier}
      />
      <RoutedPaneStatusBar />
      <RoutedPaneFooter
        mobileKeyboardVisible={mobileKeyboardVisible}
        overlays={overlays}
        props={props}
      />
    </section>
  );
}

/**
 * Hosts the per-app chrome registries (toolbar actions, the mini-app sidebar,
 * and the status bar). Keyed by the active app id upstream so each mini-app
 * mounts against fresh registries.
 */
function RoutedPaneWithRegistries(props: RoutedPaneSurfaceProps) {
  return (
    <WindowMenuProvider>
      <WindowSidebarProvider>
        <WindowStatusBarProvider>
          <RoutedPaneSurface {...props} />
        </WindowStatusBarProvider>
      </WindowSidebarProvider>
    </WindowMenuProvider>
  );
}

/**
 * The routed shell, the iPad / phone layout: one mini-app at a time, chosen by
 * the route, with an app bar, a launcher, and a taskbar. Render it inside a
 * {@link LauncherNavigationProvider} in `routed` mode, in a container that
 * gives it its size.
 *
 * Below 760px it is a phone layout whose launcher is a bottom sheet of tiles;
 * at or above it, a tablet layout whose launcher is a left rail or, at the
 * user's choice, the same sheet. The app's sidebar, toolbar actions, and
 * status bar, which it registers with the window hooks, appear in the shell's
 * sidebar, app bar, and a status row above the taskbar.
 */
export function RoutedPane({
  AppBoundary = PassThroughBoundary,
  appIds,
  launcherPlacement: fixedLauncherPlacement,
  launcherPlacementStorageKey = DEFAULT_LAUNCHER_PLACEMENT_STORAGE_KEY,
  ...props
}: RoutedPaneProps) {
  const idPrefix = useId();
  const tier = useRoutedLayoutTier();
  const {
    definition,
    route: { appId },
  } = useLauncherNavigationState();
  const [storedLauncherPlacement, setStoredLauncherPlacement] =
    useState<LauncherPlacement | null>(() =>
      fixedLauncherPlacement === undefined
        ? loadLauncherPlacement(launcherPlacementStorageKey)
        : null,
    );
  const allowLauncherPlacementToggle = fixedLauncherPlacement === undefined;
  useEffect(() => {
    if (allowLauncherPlacementToggle && storedLauncherPlacement === null) {
      setStoredLauncherPlacement(
        loadLauncherPlacement(launcherPlacementStorageKey),
      );
    }
  }, [
    allowLauncherPlacementToggle,
    launcherPlacementStorageKey,
    storedLauncherPlacement,
  ]);
  const launcherPlacement =
    fixedLauncherPlacement ?? storedLauncherPlacement ?? "side";
  const [navigationRailExpanded, setNavigationRailExpanded] = useState(false);
  // The route only ever names one of the launcher's apps, so the root route is
  // the one case that falls back to the home app.
  const activeAppId = appId ?? resolveLauncherHomeAppId(definition);
  const preferences = useOptionalStartMenuPreferences();
  const offeredAppIds = useMemo(() => {
    const ids = appIds ?? resolveLauncherOrder(definition);
    return preferences ? ids.filter(preferences.isVisible) : ids;
  }, [appIds, definition, preferences]);
  const toggleNavigationRail = useCallback(
    () => setNavigationRailExpanded(invertBoolean),
    [],
  );
  const toggleLauncherPlacement = useCallback(
    (wasOpen: boolean) => {
      if (!allowLauncherPlacementToggle) {
        return;
      }
      const next =
        (storedLauncherPlacement ?? "side") === "side" ? "bottom" : "side";
      setNavigationRailExpanded(next === "side" && wasOpen);
      setStoredLauncherPlacement(next);
      saveLauncherPlacement(launcherPlacementStorageKey, next);
    },
    [
      allowLauncherPlacementToggle,
      launcherPlacementStorageKey,
      storedLauncherPlacement,
    ],
  );

  if (activeAppId === null) {
    return null;
  }

  return (
    <RoutedPaneWithRegistries
      key={activeAppId}
      {...props}
      AppBoundary={AppBoundary}
      activeAppId={activeAppId}
      allowLauncherPlacementToggle={allowLauncherPlacementToggle}
      appIds={offeredAppIds}
      launcherPlacement={launcherPlacement}
      navPanelId={`${idPrefix}-nav-panel`}
      navigationRailExpanded={navigationRailExpanded}
      onToggleLauncherPlacement={toggleLauncherPlacement}
      onToggleNavigationRail={toggleNavigationRail}
      sheetId={`${idPrefix}-sheet`}
      sidebarId={`${idPrefix}-sidebar`}
      tier={tier}
    />
  );
}
