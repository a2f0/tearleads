import { KeyboardShortcutsButton } from "@tearleads/windowing";

// The Keyboard Shortcuts tray app: the windowing package's shortcuts control,
// styled like the tray's other buttons. Clicking it (or pressing ?) brings the
// active mini-app's, app's, and windowing framework's keyboard shortcuts into
// view.
export function KeyboardShortcutsTrayApp() {
  return (
    <KeyboardShortcutsButton className="tearleads-action-button tearleads-action-button--icon" />
  );
}
