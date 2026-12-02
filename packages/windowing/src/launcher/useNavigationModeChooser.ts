import { useOptionalNavigationModeOverride } from "./NavigationModeOverrideProvider";
import {
  isWindowedLayoutEligible,
  type NavigationMode,
  readNavigationEnvironment,
} from "./navigationMode";

/**
 * Records a layout as the user's choice with the nearest
 * {@link NavigationModeOverrideProvider}, or `null` where there is no choice to
 * offer: outside a provider, or in the routed layout where windows do not suit
 * the screen and `allowWindowed` does not offer them anyway.
 * `NavigationModeSwitch` and `NavigationModeChoices` both use it, so they
 * appear in the same places.
 */
export function useNavigationModeChooser(
  mode: NavigationMode,
  allowWindowed: boolean,
): ((next: NavigationMode) => void) | null {
  const override = useOptionalNavigationModeOverride();
  if (
    !override ||
    (mode === "routed" &&
      !allowWindowed &&
      !isWindowedLayoutEligible(readNavigationEnvironment()))
  ) {
    return null;
  }
  return override.setOverride;
}
