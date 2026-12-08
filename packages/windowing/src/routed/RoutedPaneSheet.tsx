import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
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
  type RoutedPaneNavItem,
} from "./routedPaneNavItems";
import { handleNavListKeyDown } from "./routedPaneNavKeyboard";
import { useLauncherSheetSearch } from "./useLauncherSheetSearch";
import { useMobileSheetDrag } from "./useMobileSheetDrag";
import {
  type SheetKeyboardArea,
  useSheetKeyboardArea,
} from "./useSheetKeyboardArea";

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

/**
 * The bottom-sheet navigation: the routed mini-apps the search finds, as a
 * grid of square icon-and-label tiles (styled after Explorer's New Document
 * screen). Like the tablet rail it carries no per-app contextual actions.
 * Selecting a tile navigates and dismisses.
 */
function RoutedPaneMobileNav({
  activeAppId,
  id,
  items,
  onExitTop,
  onOpen,
  onTypeAhead,
  searching,
}: {
  activeAppId: string;
  id: string;
  items: ReadonlyArray<RoutedPaneNavItem>;
  onExitTop: () => void;
  onOpen: (appId: string) => void;
  onTypeAhead: (key: string) => void;
  searching: boolean;
}) {
  const { getMiniAppHref } = useLauncherNavigationActions();

  return (
    <nav
      aria-label="Apps"
      className="routed-pane-sheet-grid"
      id={id}
      onKeyDown={(event) => {
        if (isTypeAheadKey(event)) {
          event.preventDefault();
          onTypeAhead(event.key);
          return;
        }
        handleNavListKeyDown(event, TILE_SELECTOR, true, onExitTop);
      }}
    >
      {items.map(({ appId, icon, label }, index) => (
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
  keyboardArea: SheetKeyboardArea | null,
  lockedHeight: number | null,
): SheetStyle | undefined {
  const style: SheetStyle = {};
  if (dragOffset > 0) {
    style.transform = `translateY(${dragOffset}px)`;
  }
  if (keyboardArea) {
    style["--routed-sheet-available-height"] = `${keyboardArea.available}px`;
    style["--routed-sheet-keyboard-inset"] = `${keyboardArea.inset}px`;
  } else if (lockedHeight !== null) {
    style["--routed-sheet-locked-height"] = `${lockedHeight}px`;
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

export function RoutedPaneSheet({
  activeAppId,
  allowLauncherPlacementToggle,
  appIds,
  drawerOpen,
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
  keyboardVisible: boolean;
  launcherPlacement: LauncherPlacement;
  onCloseDrawer: () => void;
  onToggleLauncherPlacement: () => void;
  sheetId: string;
  tier: RoutedLayoutTier;
}) {
  const gridId = useId();
  const sheetRef = useRef<HTMLElement>(null);
  const { changeQuery, lockedHeight, matches, query, searchRef, searching } =
    useLauncherSheetSearch({ appIds, drawerOpen, sheetRef });
  const { openMiniApp } = useLauncherNavigationActions();
  const open = (appId: string) => {
    openMiniApp({ appId });
    onCloseDrawer();
  };

  const mobileSheetDrag = useMobileSheetDrag({
    drawerOpen,
    onClose: onCloseDrawer,
  });
  const keyboardArea = useSheetKeyboardArea(
    sheetRef,
    drawerOpen && keyboardVisible,
  );

  return (
    <>
      {drawerOpen && (
        <button
          aria-label="Close menu"
          className="routed-pane-scrim"
          type="button"
          onClick={onCloseDrawer}
        />
      )}
      <aside
        aria-hidden={!drawerOpen}
        className="routed-pane-sheet"
        ref={sheetRef}
        data-dragging={mobileSheetDrag.dragging ? "true" : "false"}
        data-keyboard={keyboardArea ? "open" : "closed"}
        data-open={drawerOpen ? "true" : "false"}
        id={sheetId}
        style={
          drawerOpen
            ? getSheetStyle(
                mobileSheetDrag.dragOffset,
                keyboardArea,
                lockedHeight,
              )
            : undefined
        }
      >
        <div className="routed-pane-sheet-header">
          <RoutedPaneMobileSheetHandle
            dragging={mobileSheetDrag.dragging}
            onClick={mobileSheetDrag.handleClick}
            onPointerDown={mobileSheetDrag.handlePointerDown}
          />
          {tier === "tablet" && allowLauncherPlacementToggle && (
            <RoutedPanePlacementButton
              launcherPlacement={launcherPlacement}
              onToggle={onToggleLauncherPlacement}
            />
          )}
          <RoutedPaneSheetSearch
            gridId={gridId}
            inputRef={searchRef}
            query={query}
            onChange={changeQuery}
            onEnterTiles={() =>
              sheetRef.current
                ?.querySelector<HTMLElement>(TILE_SELECTOR)
                ?.focus()
            }
            onOpenFirstMatch={() => {
              const first = matches[0];
              if (first) open(first.appId);
            }}
          />
        </div>
        <RoutedPaneMobileNav
          activeAppId={activeAppId}
          id={gridId}
          items={matches}
          searching={searching}
          onExitTop={() => searchRef.current?.focus()}
          onOpen={open}
          onTypeAhead={(key) => {
            changeQuery(query + key);
            searchRef.current?.focus();
          }}
        />
        {searching && matches.length === 0 && (
          <p className="routed-pane-sheet-empty" role="status">
            No apps match “{query.trim()}”
          </p>
        )}
      </aside>
    </>
  );
}
