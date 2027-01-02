import { Menu, MenuItem, type MenuPosition } from "@tearleads/windowing";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import {
  InfoIcon,
  PencilSimpleIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppRowActionsButton } from "../../../components/mini-app/MiniAppTable";

/** A row's details show its values; its attribution only who wrote them. */
export type TrackerDetailLabel = "Attribution" | "Details";

export function TrackerReadActions(params: {
  detailLabel: TrackerDetailLabel;
  onEnterEdit?: (() => void) | undefined;
  /** Given the row's button, which focus comes back to. */
  onOpenDetails: (opener: HTMLElement | null) => void;
  /** The row as its controls name it, as in "Reading 1". */
  rowName: string;
}) {
  const { detailLabel, onEnterEdit, onOpenDetails, rowName } = params;
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!onEnterEdit) {
      setMenuPosition(null);
    }
  }, [onEnterEdit]);

  if (!onEnterEdit) {
    // A read-only viewer has one action, so open the detail directly instead of
    // making keyboard and pointer users traverse a one-item menu.
    return (
      <MiniAppRowActionsButton
        aria-label={`${rowName} ${detailLabel.toLowerCase()}`}
        className="tracker-read-actions"
        onClick={(event) => onOpenDetails(event.currentTarget)}
      />
    );
  }

  const toggleMenu = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (menuPosition !== null) {
      setMenuPosition(null);
      return;
    }
    // Anchor to the button box so keyboard activation, which reports 0,0
    // pointer coordinates, still opens the menu below its trigger.
    const rect = event.currentTarget.getBoundingClientRect();
    setMenuPosition({ x: rect.left, y: rect.bottom });
  };
  const closeMenu = () => setMenuPosition(null);

  return (
    <>
      <MiniAppRowActionsButton
        ref={actionsButtonRef}
        aria-expanded={menuPosition !== null}
        aria-label={`${rowName} actions`}
        className="tracker-read-actions"
        onClick={toggleMenu}
        // Keep mousedown away from the Menu outside-click handler so clicking
        // the trigger again can toggle the open menu shut.
        onMouseDown={(event) => event.stopPropagation()}
      />
      {menuPosition ? (
        <Menu direction="down" onClose={closeMenu} position={menuPosition}>
          <MenuItem
            icon={PencilSimpleIcon}
            label="Edit"
            onClick={() => {
              closeMenu();
              onEnterEdit();
            }}
          />
          <MenuItem
            icon={InfoIcon}
            label={detailLabel}
            onClick={() => {
              closeMenu();
              onOpenDetails(actionsButtonRef.current);
            }}
          />
        </Menu>
      ) : null}
    </>
  );
}
