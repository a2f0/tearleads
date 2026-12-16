import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useId,
  useRef,
} from "react";
import type { WindowingIcon } from "../icons/windowingIcon";
import { useLauncherNavigationActions } from "../launcher/LauncherNavigationProvider";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import { classNames } from "./classNames";
import type { LauncherPlacement } from "./launcherPlacement";
import { RoutedPanePlacementButton } from "./RoutedPanePlacementButton";
import { RoutedPaneSheetSearch } from "./RoutedPaneSheetSearch";
import {
  isBrowserHandledNavClick,
  keepFocusInLauncher,
} from "./routedPaneNavItems";
import { handleNavListKeyDown } from "./routedPaneNavKeyboard";
import { useLauncherSheetSearch } from "./useLauncherSheetSearch";
import { useMobileSheetDrag } from "./useMobileSheetDrag";
import {
  type SheetKeyboardArea,
  useSheetKeyboardArea,
} from "./useSheetKeyboardArea";
import { useSheetMotion } from "./useSheetMotion";

const TILE_SELECTOR = "a.routed-pane-sheet-tile";

// A single printable character typed on a tile continues the search.
function isTypeAheadKey(event: ReactKeyboardEvent<HTMLElement>): boolean {
  return (
    !event.altKey && !event.ctrlKey && !event.metaKey && /^\S$/u.test(event.key)
  );
}

function RoutedPaneMobileNavTile({
  active,
  defaultMatch,
  href,
  icon: TileIcon,
  label,
  onSelect,
}: {
  active: boolean;
  defaultMatch: boolean;
  href: string;
  icon: WindowingIcon | undefined;
  label: string;
  onSelect: () => void;
}) {
  return (
    <a
      ref={keepFocusInLauncher}
      aria-current={active ? "page" : undefined}
      className={classNames(
        "routed-pane-sheet-tile",
        active && "routed-pane-sheet-tile--active",
      )}
      data-default-match={defaultMatch ? "true" : undefined}
      href={href}
      onClick={(event) => {
        if (isBrowserHandledNavClick(event)) {
          return;
        }
        event.preventDefault();
        onSelect();
      }}
    >
      {TileIcon && <TileIcon aria-hidden="true" size={32} />}
      <span className="routed-pane-sheet-tile-label">{label}</span>
    </a>
  );
}

type LauncherSheetSearch = ReturnType<typeof useLauncherSheetSearch>;

/**
 * The bottom-sheet navigation: the routed mini-apps the search finds, as a
 * grid of square icon-and-label tiles (styled after Explorer's New Document
 * screen). Like the tablet rail it carries no per-app contextual actions.
 * Selecting a tile navigates and dismisses. Typing on a tile carries on the
 * search, and Escape clears it, as in the field.
 */
function RoutedPaneMobileNav({
  activeAppId,
  id,
  onOpen,
  search: { changeQuery, matches, query, searchRef, searching },
}: {
  activeAppId: string;
  id: string;
  onOpen: (appId: string) => void;
  search: LauncherSheetSearch;
}) {
  const { getMiniAppHref } = useLauncherNavigationActions();
  const focusSearch = () => searchRef.current?.focus();

  return (
    <>
      <nav
        aria-label="Apps"
        className="routed-pane-sheet-grid"
        id={id}
        onKeyDown={(event) => {
          if (isTypeAheadKey(event)) {
            event.preventDefault();
            changeQuery(query + event.key);
            focusSearch();
          } else if (event.key === "Escape" && searching) {
            event.preventDefault();
            changeQuery("");
            focusSearch();
          } else {
            handleNavListKeyDown(event, TILE_SELECTOR, true, focusSearch);
          }
        }}
      >
        {matches.map(({ appId, icon, label }, index) => (
          <RoutedPaneMobileNavTile
            key={appId}
            active={activeAppId === appId}
            defaultMatch={searching && index === 0}
            href={getMiniAppHref(appId)}
            icon={icon}
            label={label}
            onSelect={() => onOpen(appId)}
          />
        ))}
      </nav>
      {searching && matches.length === 0 && (
        <p className="routed-pane-sheet-empty" role="status">
          No apps match “{query.trim()}”
        </p>
      )}
    </>
  );
}

function RoutedPaneMobileSheetHandle({
  dragging,
  onClick,
  onPointerDown,
}: {
  dragging: boolean;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      aria-label="Dismiss menu"
      className="routed-pane-sheet-handle"
      data-dragging={dragging ? "true" : "false"}
      type="button"
      onClick={onClick}
      onPointerDown={onPointerDown}
    >
      <span aria-hidden="true" />
    </button>
  );
}

interface SheetStyle extends CSSProperties {
  "--routed-sheet-available-height"?: string | undefined;
  "--routed-sheet-keyboard-inset"?: string | undefined;
  "--routed-sheet-locked-height"?: string | undefined;
}

// Above a software keyboard the sheet rises and fills the room left; otherwise
// it keeps the height it had when a search began (no taller than its usual
// limit), so the field stays put while the matches narrow.
function getSheetStyle(
  dragOffset: number,
  raised: boolean,
  keyboardArea: SheetKeyboardArea | null,
  lockedHeight: number | null,
): SheetStyle | undefined {
  const style: SheetStyle = {};
  if (dragOffset > 0) {
    style.transform = `translateY(${dragOffset}px)`;
  }
  if (raised) {
    // When the host resizes its WebView for the keyboard (or there is no
    // visual viewport), keyboardArea is null and the stylesheet's fallbacks
    // fill the resized pane (`inset-block-end: 0px`, `100%`).
    if (keyboardArea) {
      style["--routed-sheet-available-height"] = `${keyboardArea.available}px`;
      style["--routed-sheet-keyboard-inset"] = `${keyboardArea.inset}px`;
    }
  } else if (lockedHeight !== null) {
    style["--routed-sheet-locked-height"] = `${lockedHeight}px`;
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

function RoutedPaneSheetHeader({
  gridId,
  mobileSheetDrag,
  onOpen,
  placement,
  search,
  sheetRef,
}: {
  gridId: string;
  mobileSheetDrag: ReturnType<typeof useMobileSheetDrag>;
  onOpen: (appId: string) => void;
  placement: {
    launcherPlacement: LauncherPlacement;
    onToggle: () => void;
  } | null;
  search: LauncherSheetSearch;
  sheetRef: RefObject<HTMLElement | null>;
}) {
  return (
    <div className="routed-pane-sheet-header">
      <RoutedPaneMobileSheetHandle
        dragging={mobileSheetDrag.dragging}
        onClick={mobileSheetDrag.handleClick}
        onPointerDown={mobileSheetDrag.handlePointerDown}
      />
      {placement && (
        <RoutedPanePlacementButton
          launcherPlacement={placement.launcherPlacement}
          onToggle={placement.onToggle}
        />
      )}
      <RoutedPaneSheetSearch
        gridId={gridId}
        inputRef={search.searchRef}
        query={search.query}
        onChange={search.changeQuery}
        onEnterTiles={() =>
          sheetRef.current?.querySelector<HTMLElement>(TILE_SELECTOR)?.focus()
        }
        onOpenFirstMatch={() => {
          const first = search.matches[0];
          if (first) onOpen(first.appId);
        }}
      />
    </div>
  );
}

export function RoutedPaneSheet({
  activeAppId,
  allowLauncherPlacementToggle,
  appIds,
  drawerOpen,
  keyboardResizesViewport,
  keyboardVisible,
  launcherPlacement,
  onCloseDrawer,
  onToggleLauncherPlacement,
  sheetId,
  tier,
}: {
  activeAppId: string;
  allowLauncherPlacementToggle: boolean;
  appIds: ReadonlyArray<string>;
  drawerOpen: boolean;
  keyboardResizesViewport: boolean;
  keyboardVisible: boolean;
  launcherPlacement: LauncherPlacement;
  onCloseDrawer: () => void;
  onToggleLauncherPlacement: () => void;
  sheetId: string;
  tier: RoutedLayoutTier;
}) {
  const gridId = useId();
  const sheetRef = useRef<HTMLElement>(null);
  const search = useLauncherSheetSearch({ appIds, drawerOpen, sheetRef });
  const { openMiniApp } = useLauncherNavigationActions();
  const open = (appId: string) => {
    openMiniApp({ appId });
    onCloseDrawer();
  };

  const mobileSheetDrag = useMobileSheetDrag({
    drawerOpen,
    onClose: onCloseDrawer,
  });
  const raised = drawerOpen && keyboardVisible;
  const keyboardArea = useSheetKeyboardArea(
    sheetRef,
    raised && !keyboardResizesViewport,
  );
  useSheetMotion({
    dragOffset: mobileSheetDrag.dragOffset,
    dragging: mobileSheetDrag.dragging,
    drawerOpen,
    keyboardAvailable: keyboardArea?.available ?? null,
    keyboardInset: keyboardArea?.inset ?? null,
    matchCount: search.matches.length,
    raised,
    searchQuery: search.query,
    sheetRef,
  });

  return (
    <>
      <button
        aria-hidden={!drawerOpen}
        aria-label="Close menu"
        className="routed-pane-scrim"
        data-open={drawerOpen ? "true" : "false"}
        tabIndex={drawerOpen ? 0 : -1}
        type="button"
        onClick={onCloseDrawer}
      />
      <aside
        aria-hidden={!drawerOpen}
        className="routed-pane-sheet"
        ref={sheetRef}
        data-dragging={mobileSheetDrag.dragging ? "true" : "false"}
        data-keyboard={raised ? "open" : "closed"}
        data-open={drawerOpen ? "true" : "false"}
        id={sheetId}
        style={
          drawerOpen
            ? getSheetStyle(
                mobileSheetDrag.dragOffset,
                raised,
                keyboardArea,
                search.lockedHeight,
              )
            : undefined
        }
      >
        <RoutedPaneSheetHeader
          gridId={gridId}
          mobileSheetDrag={mobileSheetDrag}
          onOpen={open}
          placement={
            tier === "tablet" && allowLauncherPlacementToggle
              ? { launcherPlacement, onToggle: onToggleLauncherPlacement }
              : null
          }
          search={search}
          sheetRef={sheetRef}
        />
        <RoutedPaneMobileNav
          activeAppId={activeAppId}
          id={gridId}
          search={search}
          onOpen={open}
        />
      </aside>
    </>
  );
}
