import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useMemo,
} from "react";
import { useWindowingIcons } from "../icons/WindowingIcons";
import type { WindowingIcon } from "../icons/windowingIcon";
import { useOptionalLauncherNavigationState } from "../launcher/LauncherNavigationProvider";
import {
  isLauncherAppId,
  resolveLauncherHomeAppId,
} from "../launcher/launcherDefinition";
import { Menu } from "../menu/Menu";
import { MenuPositioned } from "../menu/menuOwnership";
import {
  findTopWindow,
  useOptionalWindowStateData,
} from "../window/WindowStateProvider";
import { KeyboardShortcutsPanel } from "./KeyboardShortcutsPanel";
import { useOptionalKeyboardShortcuts } from "./KeyboardShortcutsProvider";
import {
  type ActiveKeyboardShortcutsApp,
  type KeyboardShortcutsDefinition,
  resolveKeyboardShortcutSections,
} from "./keyboardShortcuts";
import { useKeyboardShortcutsPopover } from "./useKeyboardShortcutsPopover";
import "./KeyboardShortcuts.css";

const DEFAULT_LABEL = "Keyboard shortcuts";
const DEFAULT_SHORTCUT_KEY = "?";

function stopTriggerMouseDown(event: ReactMouseEvent<HTMLButtonElement>) {
  event.stopPropagation();
}

function KeyboardShortcutsPopoverDialog({
  bodyRef,
  closeButtonRef,
  dialogRef,
  headingId,
  onClose,
  onKeyDown,
  sections,
  shortcutHint,
}: {
  readonly bodyRef: RefObject<HTMLDivElement | null>;
  readonly closeButtonRef: RefObject<HTMLButtonElement | null>;
  readonly dialogRef: RefObject<HTMLElement | null>;
  readonly headingId: string;
  readonly onClose: () => void;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  readonly sections: ReturnType<typeof resolveKeyboardShortcutSections>;
  readonly shortcutHint: string | null;
}) {
  const positioned = useContext(MenuPositioned);

  useEffect(() => {
    if (positioned) {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [dialogRef, positioned]);

  return (
    <section
      aria-labelledby={headingId}
      className="keyboard-shortcuts-popover"
      onKeyDown={onKeyDown}
      ref={dialogRef}
      role="dialog"
      tabIndex={-1}
    >
      <KeyboardShortcutsPanel
        bodyRef={bodyRef}
        closeButtonRef={closeButtonRef}
        headingId={headingId}
        onClose={onClose}
        sections={sections}
        shortcutHint={shortcutHint}
      />
    </section>
  );
}

function resolveActiveLauncherAppId(
  launcher: NonNullable<ReturnType<typeof useOptionalLauncherNavigationState>>,
  windows:
    | NonNullable<ReturnType<typeof useOptionalWindowStateData>>["windows"]
    | undefined,
): string | null {
  const { definition, mode, route } = launcher;
  if (mode === "routed") {
    return route.appId ?? resolveLauncherHomeAppId(definition);
  }
  if (!windows) {
    return null;
  }
  const topWindow = findTopWindow(
    windows,
    (candidate) =>
      !candidate.minimized && isLauncherAppId(definition, candidate.appId),
  );
  return topWindow && isLauncherAppId(definition, topWindow.appId)
    ? topWindow.appId
    : null;
}

function useActiveLauncherShortcutsApp(): ActiveKeyboardShortcutsApp | null {
  const launcher = useOptionalLauncherNavigationState();
  const windowState = useOptionalWindowStateData();

  return useMemo(() => {
    if (!launcher) {
      return null;
    }
    const activeAppId = resolveActiveLauncherAppId(
      launcher,
      windowState?.windows,
    );
    const app = activeAppId ? launcher.definition.apps[activeAppId] : undefined;
    if (
      !activeAppId ||
      !app?.keyboardShortcuts ||
      app.keyboardShortcuts.length === 0
    ) {
      return null;
    }
    return {
      icon: app.icon,
      id: activeAppId,
      shortcuts: app.keyboardShortcuts,
      title: app.title,
    };
  }, [launcher, windowState]);
}

export interface KeyboardShortcutsButtonProps {
  /**
   * Classes for the button. They replace the default
   * `keyboard-shortcuts-button` styling, so a host's own button styles apply
   * alone.
   */
  readonly className?: string | undefined;
  /** Override the shortcut definition from {@link KeyboardShortcutsProvider}. */
  readonly definition?: KeyboardShortcutsDefinition | undefined;
  /** The glyph; defaults to the `keyboardShortcuts` windowing icon. */
  readonly icon?: WindowingIcon | undefined;
  /** Accessible label and tooltip. Defaults to `"Keyboard shortcuts"`. */
  readonly label?: string | undefined;
  /**
   * Key that toggles the shortcuts popover outside editable controls and open
   * menus or dialogs. Defaults to `"?"`. Pass `null` to disable.
   */
  readonly shortcutKey?: string | null | undefined;
}

/**
 * The keyboard shortcuts control, for a taskbar's system tray: clicking it
 * (or pressing `?` outside editable controls) brings up a themed, scrollable
 * reference of the active mini-app's, host's, and windowing framework's
 * keyboard shortcuts.
 */
export function KeyboardShortcutsButton({
  className,
  definition: definitionProp,
  icon,
  label = DEFAULT_LABEL,
  shortcutKey = DEFAULT_SHORTCUT_KEY,
}: KeyboardShortcutsButtonProps) {
  const Icon = useWindowingIcons().keyboardShortcuts;
  const ButtonIcon = icon ?? Icon;
  const dialogId = useId();
  const headingId = useId();
  const contextShortcuts = useOptionalKeyboardShortcuts();
  const launcher = useOptionalLauncherNavigationState();
  const windowState = useOptionalWindowStateData();
  const activeApp = useActiveLauncherShortcutsApp();
  const definition = definitionProp ?? contextShortcuts?.definition;
  const resolvedMode = launcher?.mode ?? (windowState ? "windowed" : undefined);

  const sections = useMemo(
    () =>
      resolveKeyboardShortcutSections({
        activeApp,
        definition,
        mode: resolvedMode,
      }),
    [activeApp, definition, resolvedMode],
  );

  const controller = useKeyboardShortcutsPopover(shortcutKey);

  if (sections.length === 0) {
    return null;
  }

  const tooltip = shortcutKey ? `${label} (${shortcutKey})` : label;

  return (
    <>
      <button
        aria-controls={controller.isOpen ? dialogId : undefined}
        aria-expanded={controller.isOpen}
        aria-haspopup="dialog"
        aria-label={label}
        className={className ?? "keyboard-shortcuts-button"}
        onClick={controller.handleToggleClick}
        onContextMenu={controller.closeWithoutFocusRestore}
        onMouseDown={controller.isOpen ? stopTriggerMouseDown : undefined}
        ref={controller.buttonRef}
        title={tooltip}
        type="button"
      >
        <ButtonIcon aria-hidden="true" focusable="false" size={20} />
      </button>
      {controller.state.status === "open" && (
        <Menu
          id={dialogId}
          keyboardNavigation={false}
          onClose={controller.closeWithoutFocusRestore}
          position={controller.state.position}
        >
          <KeyboardShortcutsPopoverDialog
            bodyRef={controller.bodyRef}
            closeButtonRef={controller.closeButtonRef}
            dialogRef={controller.dialogRef}
            headingId={headingId}
            onClose={controller.closeWithRestore}
            onKeyDown={controller.handleDialogKeyDown}
            sections={sections}
            shortcutHint={shortcutKey}
          />
        </Menu>
      )}
    </>
  );
}
