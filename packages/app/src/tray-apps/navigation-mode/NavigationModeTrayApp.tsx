import { NavigationModeSwitch } from "@tearleads/windowing";
import { useLayoutChoice } from "../../navigation/useLayoutChoice";

/**
 * The Layout Switch tray app: the windowing package's windowed/routed switch,
 * styled like the tray's other buttons. It offers the layout the pane is not
 * showing and always writes an explicit override, so the user can switch
 * between the default tablet shell and windows, as Settings > General's Layout
 * choice does. It hides where that choice does, such as the native Capacitor
 * app.
 */
export function NavigationModeTrayApp() {
  const layout = useLayoutChoice();
  return (
    layout && (
      <NavigationModeSwitch
        {...layout}
        className="tearleads-action-button tearleads-action-button--icon"
      />
    )
  );
}
