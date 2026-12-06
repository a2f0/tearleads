import { classNames } from "../../../components/shared/classNames";
import { type PaneSide, selfPaneLabel } from "../../pane/dual-pane";
import "./PeerSwitcher.css";

const PEER_SIDES = ["left", "right"] as const satisfies readonly PaneSide[];

/**
 * Compact Peer 1 / Peer 2 switcher for the routed taskbar on narrow screens
 * where the two demo peers cannot sit side by side. Mirrors WorkspaceSwitcher's
 * bordered square chip treatment so the active peer stands out cleanly over
 * the muted taskbar in every theme.
 */
export function PeerSwitcher({
  activePeerSide,
  onSelectPeerSide,
}: {
  readonly activePeerSide: PaneSide;
  readonly onSelectPeerSide: (side: PaneSide) => void;
}) {
  return (
    <div className="peer-switcher">
      {PEER_SIDES.map((side, index) => {
        const label = selfPaneLabel(side);
        const active = activePeerSide === side;
        return (
          <button
            aria-label={label}
            aria-pressed={active}
            className={classNames(
              "tearleads-action-button",
              "tearleads-action-button--icon",
              "peer-switcher-button",
              active && "peer-switcher-button--active",
            )}
            key={side}
            title={label}
            type="button"
            onClick={() => onSelectPeerSide(side)}
          >
            {index + 1}
          </button>
        );
      })}
    </div>
  );
}
