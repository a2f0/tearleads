import { afterEach, expect, test } from "bun:test";
import { cleanup } from "@testing-library/react";
import {
  formatKeyboardShortcutKey,
  resolveKeyboardShortcutSections,
  WINDOWING_KEYBOARD_SHORTCUTS,
} from "./keyboardShortcuts";
import {
  INITIAL_KEYBOARD_SHORTCUTS_POPOVER_STATE,
  shouldHandleShortcutToggleKeyDown,
  transitionKeyboardShortcutsPopover,
} from "./keyboardShortcutsMachine";

afterEach(cleanup);

test("formatKeyboardShortcutKey normalizes keys, preserves custom keys, and distinguishes hints", () => {
  expect(formatKeyboardShortcutKey("ArrowUp")).toEqual({
    accessibleLabel: "Up arrow",
    kind: "key",
    label: "↑",
  });
  expect(formatKeyboardShortcutKey("ArrowLeft")).toEqual({
    accessibleLabel: "Left arrow",
    kind: "key",
    label: "←",
  });
  expect(formatKeyboardShortcutKey("Escape")).toEqual({
    accessibleLabel: "Escape",
    kind: "key",
    label: "Esc",
  });
  expect(formatKeyboardShortcutKey("PageDown")).toEqual({
    accessibleLabel: "Page Down",
    kind: "key",
    label: "PgDn",
  });
  expect(formatKeyboardShortcutKey("ContextMenu")).toEqual({
    accessibleLabel: "Context menu key",
    kind: "key",
    label: "Menu",
  });
  expect(formatKeyboardShortcutKey(" ")).toEqual({
    kind: "key",
    label: "Space",
  });
  expect(formatKeyboardShortcutKey("F6")).toEqual({ kind: "key", label: "F6" });
  expect(formatKeyboardShortcutKey("Arrows")).toEqual({
    kind: "hint",
    label: "Arrow keys",
  });
  expect(formatKeyboardShortcutKey("Type")).toEqual({
    kind: "hint",
    label: "Type to filter",
  });
});

test("resolveKeyboardShortcutSections filters by mode and prepends the active app", () => {
  const hostDefinition = {
    sections: [
      {
        id: "host-lists",
        shortcuts: [
          {
            chords: [["ArrowUp"], ["ArrowDown"]],
            description: "Move rows",
            id: "rows",
          },
          {
            chords: [["W"]],
            description: "Windowed only",
            id: "windowed-only",
            modes: ["windowed"] as const,
          },
        ],
        title: "Lists",
      },
      {
        id: "routed-only-section",
        modes: ["routed"] as const,
        shortcuts: [
          {
            chords: [["R"]],
            description: "Routed only",
            id: "routed-only",
          },
        ],
        title: "Routed extras",
      },
    ],
  };

  const windowed = resolveKeyboardShortcutSections({
    activeApp: {
      id: "explorer",
      shortcuts: [
        {
          chords: [["ArrowRight"]],
          description: "Expand folder",
          id: "expand",
        },
      ],
      title: "Explorer",
    },
    definition: hostDefinition,
    mode: "windowed",
  });

  expect(windowed.map((section) => section.id)).toEqual([
    "active-app:explorer",
    "windowing-panes",
    "windowing-chrome",
    "host-lists",
  ]);
  expect(windowed[0]?.badge).toBe("Current app");
  expect(windowed[1]?.shortcuts.map((entry) => entry.id)).toContain(
    "pane-tab-windowed",
  );
  expect(windowed[1]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "pane-tab-routed",
  );
  expect(windowed[1]?.shortcuts.map((entry) => entry.id)).toContain(
    "pane-back-windowed",
  );
  expect(windowed[1]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "pane-history-routed",
  );
  expect(windowed[2]?.shortcuts.map((entry) => entry.id)).toContain(
    "chrome-desktop-icons",
  );
  expect(windowed[2]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "chrome-routed-launcher",
  );

  const routed = resolveKeyboardShortcutSections({
    activeApp: null,
    definition: hostDefinition,
    mode: "routed",
  });

  expect(routed.map((section) => section.id)).toEqual([
    "windowing-panes",
    "windowing-chrome",
    "host-lists",
    "routed-only-section",
  ]);
  expect(routed[0]?.shortcuts.map((entry) => entry.id)).toContain(
    "pane-tab-routed",
  );
  expect(routed[0]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "pane-tab-windowed",
  );
  expect(routed[0]?.shortcuts.map((entry) => entry.id)).toContain(
    "pane-history-routed",
  );
  expect(routed[1]?.shortcuts.map((entry) => entry.id)).toContain(
    "chrome-routed-launcher",
  );
  expect(routed[2]?.shortcuts.map((entry) => entry.id)).toEqual(["rows"]);

  // Unknown navigation mode omits mode-scoped rows rather than showing both
  // windowed and routed variants together.
  const modeUnknown = resolveKeyboardShortcutSections({
    activeApp: null,
    definition: hostDefinition,
  });
  expect(modeUnknown.map((section) => section.id)).toEqual([
    "windowing-panes",
    "windowing-chrome",
    "host-lists",
  ]);
  expect(modeUnknown[0]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "pane-tab-windowed",
  );
  expect(modeUnknown[0]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "pane-tab-routed",
  );
  expect(modeUnknown[0]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "pane-back-windowed",
  );
  expect(modeUnknown[0]?.shortcuts.map((entry) => entry.id)).not.toContain(
    "pane-history-routed",
  );
});

test("resolveKeyboardShortcutSections honors includeWindowingDefaults: false", () => {
  const sections = resolveKeyboardShortcutSections({
    definition: {
      includeWindowingDefaults: false,
      sections: [
        {
          id: "custom",
          shortcuts: [{ chords: [["K"]], description: "Command", id: "cmd" }],
          title: "Custom",
        },
      ],
    },
  });

  expect(sections.map((section) => section.id)).toEqual(["custom"]);
  expect(WINDOWING_KEYBOARD_SHORTCUTS.length).toBeGreaterThan(0);
});

test("transitionKeyboardShortcutsPopover stores restoreFocusTo in the open state", () => {
  const closed = INITIAL_KEYBOARD_SHORTCUTS_POPOVER_STATE;
  expect(transitionKeyboardShortcutsPopover(closed, { type: "close" })).toBe(
    closed,
  );

  const trigger = document.createElement("button");
  const opened = transitionKeyboardShortcutsPopover(closed, {
    position: { x: 100, y: 200 },
    restoreFocusTo: trigger,
    type: "open",
  });
  expect(opened).toEqual({
    position: { x: 100, y: 200 },
    restoreFocusTo: trigger,
    status: "open",
  });
  expect(transitionKeyboardShortcutsPopover(opened, { type: "close" })).toEqual(
    closed,
  );
});

test("shouldHandleShortcutToggleKeyDown guards editable targets, menus, hidden panes, and sibling panes", () => {
  const paneOne = document.createElement("section");
  paneOne.setAttribute("role", "application");
  const buttonOne = document.createElement("button");
  const listOne = document.createElement("button");
  const inputOne = document.createElement("input");
  const menuOne = document.createElement("div");
  menuOne.setAttribute("role", "menu");
  const menuItem = document.createElement("button");
  menuOne.append(menuItem);
  paneOne.append(buttonOne, listOne, inputOne, menuOne);

  const paneTwo = document.createElement("section");
  paneTwo.setAttribute("role", "application");
  const buttonTwo = document.createElement("button");
  const listTwo = document.createElement("button");
  paneTwo.append(buttonTwo, listTwo);

  document.body.append(paneOne, paneTwo);

  const baseEvent = {
    altKey: false,
    ctrlKey: false,
    defaultPrevented: false,
    key: "?",
    metaKey: false,
    repeat: false,
  };

  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonOne,
      event: { ...baseEvent, target: listOne },
      isOpen: false,
      popover: null,
      screensaverActive: false,
      shortcutKey: "?",
    }),
  ).toBe(true);

  // Focus inside Pane 2 must not trigger Pane 1's button.
  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonOne,
      event: { ...baseEvent, target: listTwo },
      isOpen: false,
      popover: null,
      screensaverActive: false,
      shortcutKey: "?",
    }),
  ).toBe(false);

  // Focus on document.body follows the last focused visible pane.
  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonOne,
      event: { ...baseEvent, target: document.body },
      isOpen: false,
      lastFocusedScope: paneTwo,
      popover: null,
      screensaverActive: false,
      shortcutKey: "?",
    }),
  ).toBe(false);
  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonTwo,
      event: { ...baseEvent, target: document.body },
      isOpen: false,
      lastFocusedScope: paneTwo,
      popover: null,
      screensaverActive: false,
      shortcutKey: "?",
    }),
  ).toBe(true);

  // Editable inputs and open menus suppress `?`.
  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonOne,
      event: { ...baseEvent, target: inputOne },
      isOpen: false,
      popover: null,
      screensaverActive: false,
      shortcutKey: "?",
    }),
  ).toBe(false);
  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonOne,
      event: { ...baseEvent, target: menuItem },
      isOpen: false,
      popover: null,
      screensaverActive: false,
      shortcutKey: "?",
    }),
  ).toBe(false);

  // Screensaver active or hidden pane suppresses `?`.
  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonOne,
      event: { ...baseEvent, target: listOne },
      isOpen: false,
      popover: null,
      screensaverActive: true,
      shortcutKey: "?",
    }),
  ).toBe(false);

  paneOne.style.display = "none";
  expect(
    shouldHandleShortcutToggleKeyDown({
      button: buttonOne,
      event: { ...baseEvent, target: document.body },
      isOpen: false,
      popover: null,
      screensaverActive: false,
      shortcutKey: "?",
    }),
  ).toBe(false);

  paneOne.remove();
  paneTwo.remove();
});
