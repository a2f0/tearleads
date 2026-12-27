import {
  useWindowFileMenuItem,
  useWindowTitleBarAction,
} from "@tearleads/windowing";
import { useMemo } from "react";
import { PlusIcon } from "../../../components/icons/themedIcons";
import { CALENDAR_LABELS } from "../labels";

export function useCalendarChromeActions(params: {
  readonly canCreateCalendar: boolean;
  readonly canImportIcs: boolean;
  readonly hasWritableCalendar: boolean;
  readonly modalOpen: boolean;
  readonly onCreateCalendar: () => void;
  readonly onCreateEvent: () => void;
  readonly onImportIcs: () => void;
}) {
  const {
    canCreateCalendar,
    canImportIcs,
    hasWritableCalendar,
    modalOpen,
    onCreateCalendar,
    onCreateEvent,
    onImportIcs,
  } = params;

  useWindowFileMenuItem({
    disabled: modalOpen || !hasWritableCalendar,
    id: "calendar-new-event",
    label: CALENDAR_LABELS.createEventAction,
    onClick: onCreateEvent,
    priority: 100,
  });

  useWindowFileMenuItem({
    disabled: modalOpen || !canCreateCalendar,
    id: "calendar-new-calendar",
    label: CALENDAR_LABELS.createCalendarAction,
    onClick: onCreateCalendar,
    priority: 90,
  });

  useWindowFileMenuItem({
    disabled: modalOpen || !canImportIcs,
    id: "calendar-import-ics",
    label: CALENDAR_LABELS.importIcsAction,
    onClick: onImportIcs,
    priority: 80,
  });

  const primaryAction = useMemo(() => {
    if (hasWritableCalendar) {
      return {
        disabled: modalOpen,
        icon: <PlusIcon aria-hidden size={18} />,
        id: "calendar-titlebar-new-event",
        label: CALENDAR_LABELS.createEventAction,
        onClick: onCreateEvent,
        priority: 100,
      };
    }
    if (canCreateCalendar) {
      return {
        disabled: modalOpen,
        icon: <PlusIcon aria-hidden size={18} />,
        id: "calendar-titlebar-new-calendar",
        label: CALENDAR_LABELS.createCalendarAction,
        onClick: onCreateCalendar,
        priority: 100,
      };
    }
    return null;
  }, [
    canCreateCalendar,
    hasWritableCalendar,
    modalOpen,
    onCreateCalendar,
    onCreateEvent,
  ]);

  useWindowTitleBarAction(primaryAction);
}
