import { AppWindowIcon } from "@phosphor-icons/react/dist/csr/AppWindow";
import { ArrowDownIcon } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { ArrowLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { CaretLeftIcon } from "@phosphor-icons/react/dist/csr/CaretLeft";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { DeviceTabletIcon } from "@phosphor-icons/react/dist/csr/DeviceTablet";
import { KeyboardIcon } from "@phosphor-icons/react/dist/csr/Keyboard";
import { SidebarSimpleIcon } from "@phosphor-icons/react/dist/csr/SidebarSimple";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useMemo,
} from "react";
import type { WindowingIcon } from "./windowingIcon";

/** The icons the window chrome draws on its own, by the role each plays. */
export interface WindowingIcons {
  /** Back, in a window's toolbar and the routed shell's app bar. */
  back: WindowingIcon;
  /** Closes the keyboard shortcuts panel. */
  close: WindowingIcon;
  /** Forward, in the routed shell's app bar. */
  forward: WindowingIcon;
  /** The keyboard shortcuts button, and the panel's heading. */
  keyboardShortcuts: WindowingIcon;
  /** Moves the routed shell's launcher from the side to the bottom. */
  launcherToBottom: WindowingIcon;
  /** Moves the routed shell's launcher from the bottom to the side. */
  launcherToSide: WindowingIcon;
  /** Move Backward, in a title bar's context menu. */
  moveBackward: WindowingIcon;
  /** Move Forward, in a title bar's context menu. */
  moveForward: WindowingIcon;
  /** A window's refresh action. */
  refresh: WindowingIcon;
  /** The layout switch, while it offers the routed (tablet) layout. */
  routedLayout: WindowingIcon;
  /** Shows or hides the routed shell's sidebar and navigation rail. */
  sidebarToggle: WindowingIcon;
  /** The layout switch, while it offers the windowed layout. */
  windowedLayout: WindowingIcon;
}

const PHOSPHOR_ICONS: WindowingIcons = {
  back: CaretLeftIcon,
  close: XIcon,
  forward: CaretRightIcon,
  keyboardShortcuts: KeyboardIcon,
  launcherToBottom: ArrowDownIcon,
  launcherToSide: ArrowLeftIcon,
  moveBackward: ArrowDownIcon,
  moveForward: ArrowUpIcon,
  refresh: ArrowsClockwiseIcon,
  routedLayout: DeviceTabletIcon,
  sidebarToggle: SidebarSimpleIcon,
  windowedLayout: AppWindowIcon,
};

const WindowingIconsContext = createContext<WindowingIcons>(PHOSPHOR_ICONS);

/** The chrome's icons: Phosphor's, unless a provider replaces them. */
export function useWindowingIcons(): WindowingIcons {
  return useContext(WindowingIconsContext);
}

/**
 * Draws the chrome inside it with `icons` in place of its Phosphor defaults, so
 * the chrome can match a host's icon set. An icon left out keeps the one from
 * the nearest provider above, or the default.
 */
export function WindowingIconsProvider({
  children,
  icons,
}: PropsWithChildren<{ icons: Partial<WindowingIcons> }>) {
  const inherited = useWindowingIcons();
  // Memoized on each role's icon, not on `icons`, so an inline object of
  // unchanged icons does not re-render the chrome.
  const {
    back,
    close,
    forward,
    keyboardShortcuts,
    launcherToBottom,
    launcherToSide,
    moveBackward,
    moveForward,
    refresh,
    routedLayout,
    sidebarToggle,
    windowedLayout,
  } = icons;
  const value = useMemo(
    (): WindowingIcons => ({
      back: back ?? inherited.back,
      close: close ?? inherited.close,
      forward: forward ?? inherited.forward,
      keyboardShortcuts: keyboardShortcuts ?? inherited.keyboardShortcuts,
      launcherToBottom: launcherToBottom ?? inherited.launcherToBottom,
      launcherToSide: launcherToSide ?? inherited.launcherToSide,
      moveBackward: moveBackward ?? inherited.moveBackward,
      moveForward: moveForward ?? inherited.moveForward,
      refresh: refresh ?? inherited.refresh,
      routedLayout: routedLayout ?? inherited.routedLayout,
      sidebarToggle: sidebarToggle ?? inherited.sidebarToggle,
      windowedLayout: windowedLayout ?? inherited.windowedLayout,
    }),
    [
      back,
      close,
      forward,
      inherited,
      keyboardShortcuts,
      launcherToBottom,
      launcherToSide,
      moveBackward,
      moveForward,
      refresh,
      routedLayout,
      sidebarToggle,
      windowedLayout,
    ],
  );
  return (
    <WindowingIconsContext.Provider value={value}>
      {children}
    </WindowingIconsContext.Provider>
  );
}
