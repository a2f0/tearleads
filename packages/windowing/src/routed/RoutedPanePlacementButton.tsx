import { useWindowingIcons } from "../icons/WindowingIcons";
import type { LauncherPlacement } from "./launcherPlacement";

export function RoutedPanePlacementButton({
  launcherPlacement,
  onToggle,
}: {
  launcherPlacement: LauncherPlacement;
  onToggle: () => void;
}) {
  const { launcherToBottom: ToBottomIcon, launcherToSide: ToSideIcon } =
    useWindowingIcons();
  const label =
    launcherPlacement === "side"
      ? "Move launcher to bottom"
      : "Move launcher to side";

  return (
    <button
      aria-label={label}
      className="routed-pane-iconbutton routed-pane-placement-button"
      title={label}
      type="button"
      onClick={onToggle}
    >
      {launcherPlacement === "side" ? (
        <ToBottomIcon aria-hidden size={18} />
      ) : (
        <ToSideIcon aria-hidden size={18} />
      )}
    </button>
  );
}
