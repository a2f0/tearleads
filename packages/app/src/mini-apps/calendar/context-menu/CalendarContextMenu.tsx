import {
  type ContextMenuState,
  Menu,
  MenuItem,
  useContextMenuState,
} from "@tearleads/windowing";
import { type MouseEvent, useCallback } from "react";
import { CalendarIcon, PlusIcon } from "../../../components/icons/themedIcons";
import { CALENDAR_LABELS } from "../labels";

interface CalendarDateContextMenuTarget {
  readonly dateIso: string;
  readonly startTime: string | null;
}

export type CalendarContextMenuState =
  ContextMenuState<CalendarDateContextMenuTarget>;

export type CalendarDateContextMenuHandler = (
  event: MouseEvent<HTMLElement>,
  dateIso: string,
  startTime?: string | null,
) => void;

interface CalendarContextMenuModel {
  readonly closeContextMenu: () => void;
  readonly contextMenu: CalendarContextMenuState | null;
  readonly handleDateContextMenu: CalendarDateContextMenuHandler;
}

function findCalendarDateContextTarget(
  target: EventTarget | null,
  container?: HTMLElement | null,
): CalendarDateContextMenuTarget | null {
  if (!(target instanceof Element)) return null;
  const ignored = target.closest<HTMLElement>("[data-calendar-entry]");
  if (ignored && (!container || container.contains(ignored))) {
    return null;
  }
  const dateElement = target.closest<HTMLElement>("[data-date]");
  if (!dateElement || (container && !container.contains(dateElement))) {
    return null;
  }
  const dateIso = dateElement.getAttribute("data-date");
  if (!dateIso) return null;
  const slotElement = target.closest<HTMLElement>("[data-start-time]");
  const startTime =
    slotElement && dateElement.contains(slotElement)
      ? slotElement.getAttribute("data-start-time")
      : null;
  return { dateIso, startTime };
}

export function handleDelegatedCalendarDateContextMenu(
  event: MouseEvent<HTMLElement>,
  onDateContextMenu: CalendarDateContextMenuHandler,
): void {
  if (event.defaultPrevented) return;
  const target = findCalendarDateContextTarget(
    event.target,
    event.currentTarget,
  );
  if (!target) return;
  onDateContextMenu(event, target.dateIso, target.startTime);
}

export function useCalendarContextMenu(): CalendarContextMenuModel {
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<CalendarDateContextMenuTarget>();

  const handleDateContextMenu = useCallback<CalendarDateContextMenuHandler>(
    (event, dateIso, startTime = null) => {
      openContextMenu(event, { dateIso, startTime });
    },
    [openContextMenu],
  );

  return {
    closeContextMenu,
    contextMenu,
    handleDateContextMenu,
  };
}

export function CalendarContextMenuLayer(params: {
  readonly canCreateCalendar: boolean;
  readonly closeContextMenu: () => void;
  readonly contextMenu: CalendarContextMenuState | null;
  readonly hasWritableCalendar: boolean;
  readonly modalOpen?: boolean;
  readonly onCreateCalendar: () => void;
  readonly onCreateEvent: (dateIso: string, startTime: string | null) => void;
}) {
  const {
    canCreateCalendar,
    closeContextMenu,
    contextMenu,
    hasWritableCalendar,
    modalOpen = false,
    onCreateCalendar,
    onCreateEvent,
  } = params;

  if (!contextMenu) {
    return null;
  }

  const target = contextMenu.id;
  const createEventDisabled = modalOpen || !hasWritableCalendar;
  return (
    <Menu
      direction="down"
      onClose={closeContextMenu}
      position={contextMenu.position}
    >
      <MenuItem
        disabled={createEventDisabled}
        icon={PlusIcon}
        label={CALENDAR_LABELS.createEventAction}
        onClick={() => {
          if (createEventDisabled) return;
          closeContextMenu();
          onCreateEvent(target.dateIso, target.startTime);
        }}
      />
      {!hasWritableCalendar && canCreateCalendar ? (
        <MenuItem
          disabled={modalOpen}
          icon={CalendarIcon}
          label={CALENDAR_LABELS.createCalendarAction}
          onClick={() => {
            if (modalOpen) return;
            closeContextMenu();
            onCreateCalendar();
          }}
        />
      ) : null}
    </Menu>
  );
}
