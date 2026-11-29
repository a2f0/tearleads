import { useWindowStatusBarRegistration } from "../window/WindowStatusBarContext";

/**
 * The routed shell's status bar: the row below the content pane that the
 * active app claims with `useWindowStatusBar`, as a window's status bar is.
 * Unclaimed, it renders nothing and its grid row collapses.
 */
export function RoutedPaneStatusBar() {
  const registration = useWindowStatusBarRegistration();
  if (!registration) {
    return null;
  }

  return <div className="routed-pane-statusbar">{registration.content}</div>;
}
