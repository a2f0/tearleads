import type { KeyboardShortcutEntry } from "@tearleads/windowing";
import type { MiniAppId } from "../types";

/**
 * Per-mini-app keyboard shortcuts attached to each app's `MiniAppDefinition`.
 * Shown as the leading "Current app" section in the Keyboard Shortcuts tray
 * popover while that mini-app is active.
 */
export const MINI_APP_KEYBOARD_SHORTCUTS = {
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
      chords: [["ArrowDown"]],
      description:
        "Jump from the New Document or Blob Browser filter into matching items",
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
    {
      chords: [["F6"], ["Shift", "F6"]],
      description: "Switch between the sidebar and editor while typing",
      id: "notes-editor-switch",
    },
  ],
  search: [
    {
      chords: [["ArrowDown"]],
      description: "Jump from the search box into matching results",
      id: "search-jump-results",
    },
    {
      chords: [["Escape"]],
      description: "Clear the search query",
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
