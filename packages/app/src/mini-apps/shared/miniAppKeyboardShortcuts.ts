import type { KeyboardShortcutEntry } from "@tearleads/windowing";
import type { MiniAppId } from "../types";

/**
 * Per-mini-app keyboard shortcuts attached to each app's `MiniAppDefinition`.
 * Shown as the leading "Current app" section in the Keyboard Shortcuts tray
 * popover while that mini-app is active.
 */
export const MINI_APP_KEYBOARD_SHORTCUTS = {
  calendar: [
    {
      chords: [["t"]],
      description: "Jump to today",
      id: "calendar-today",
    },
    {
      chords: [["1"], ["2"], ["3"], ["4"]],
      description: "Switch between Month, Week, Day, and Agenda views",
      id: "calendar-view-switch",
    },
    {
      chords: [["n"]],
      description: "Create a new event",
      id: "calendar-new-event",
    },
  ],
  contacts: [
    {
      chords: [["ArrowRight"]],
      description: "Jump from the contact list into the detail pane",
      id: "contacts-sidebar-enter",
    },
  ],
  explorer: [
    {
      chords: [["ArrowRight"]],
      description: "Expand folder, move to first child, or enter content pane",
      id: "explorer-tree-expand",
    },
    {
      chords: [["ArrowLeft"]],
      description: "Collapse folder or jump to parent folder",
      id: "explorer-tree-collapse",
    },
    {
      chords: [["ArrowDown"], ["ArrowUp"]],
      description:
        "Move between the folder search or filter box and matching items",
      id: "explorer-filter-results",
    },
    {
      chords: [["Escape"]],
      description: "Clear the active New Document or Blob Browser filter",
      id: "explorer-filter-clear",
    },
    {
      chords: [["Type"]],
      description: "Filter folders in Move and Link destination pickers",
      id: "explorer-folder-picker",
    },
  ],
  notes: [
    {
      chords: [["ArrowRight"]],
      description: "Jump from the notes list into the editor",
      id: "notes-sidebar-enter",
    },
  ],
  search: [
    {
      chords: [["ArrowDown"], ["ArrowUp"]],
      description: "Move between the search box and matching results",
      id: "search-jump-results",
    },
    {
      chords: [["Escape"]],
      description: "Clear the search query from anywhere in Search",
      id: "search-clear",
    },
    {
      chords: [["Type"]],
      description: "Filter folders in the folder dropdown",
      id: "search-folder-picker",
    },
  ],
} as const satisfies Partial<
  Readonly<Record<MiniAppId, ReadonlyArray<KeyboardShortcutEntry>>>
>;
