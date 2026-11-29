import type { KeyboardShortcutsDefinition } from "@tearleads/windowing";

/**
 * Tearleads' shared mini-app kit keyboard shortcuts, paired with
 * `@tearleads/windowing`'s built-in pane navigation and chrome shortcuts.
 * Per-mini-app shortcuts live on each app's `MiniAppDefinition` in
 * `mini-apps/registry.ts`.
 */
export const APP_KEYBOARD_SHORTCUTS: KeyboardShortcutsDefinition = {
  includeWindowingDefaults: true,
  sections: [
    {
      id: "app-lists-grids",
      shortcuts: [
        {
          chords: [["ArrowUp"], ["ArrowDown"]],
          description: "Move between list and table rows",
          id: "list-move",
        },
        {
          chords: [["ArrowLeft"], ["ArrowRight"], ["ArrowUp"], ["ArrowDown"]],
          description: "Move across grid tiles",
          id: "grid-move",
        },
        {
          chords: [["Home"], ["End"]],
          description: "Jump to first or last item",
          id: "list-jump",
        },
        {
          chords: [["PageUp"], ["PageDown"]],
          description: "Jump by page",
          id: "list-page",
        },
        {
          chords: [["Enter"], ["Space"]],
          description: "Open or activate the focused item",
          id: "list-activate",
        },
        {
          chords: [["ArrowLeft"], ["ArrowRight"]],
          description:
            "Resize table column from header controls (Shift steps faster)",
          id: "table-column-resize",
        },
      ],
      title: "Lists, Tables & Grids",
    },
    {
      id: "app-controls",
      shortcuts: [
        {
          chords: [["ArrowRight"]],
          description: "Step from a sidebar list into the content pane",
          id: "sidebar-to-content",
        },
        {
          chords: [["Type"]],
          description: "Filter searchable dropdowns and folder pickers live",
          id: "select-filter",
        },
        {
          chords: [["ArrowLeft"], ["ArrowRight"], ["Home"], ["End"]],
          description: "Switch between tabs",
          id: "tabs-switch",
        },
      ],
      title: "Sidebars, Tabs & Pickers",
    },
  ],
};
