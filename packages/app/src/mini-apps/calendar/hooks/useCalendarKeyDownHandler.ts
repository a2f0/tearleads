import { type KeyboardEvent as ReactKeyboardEvent, useCallback } from "react";
import type { CalendarController } from "./useCalendarController";

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export function useCalendarKeyDownHandler(params: {
  readonly anchorDate: string;
  readonly clearSearch: () => void;
  readonly contextMenuOpen: boolean;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly focusSearch: () => boolean;
  readonly goToday: CalendarController["goToday"];
  readonly hasWritableCalendar: boolean;
  readonly isSearchActive: boolean;
  readonly itemOpen: boolean;
  readonly modalStatus: CalendarController["modal"]["status"];
  readonly setView: CalendarController["setView"];
}) {
  const {
    anchorDate,
    clearSearch,
    contextMenuOpen,
    dispatchModal,
    focusSearch,
    goToday,
    hasWritableCalendar,
    isSearchActive,
    itemOpen,
    modalStatus,
    setView,
  } = params;
  return useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (
        modalStatus !== "closed" ||
        itemOpen ||
        contextMenuOpen ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (event.key === "Escape" && isSearchActive) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
        focusSearch();
        return;
      }
      if (isEditableKeyboardTarget(event.target)) {
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        focusSearch();
        return;
      }
      switch (event.key.toLowerCase()) {
        case "t":
          goToday();
          break;
        case "1":
          setView("month");
          break;
        case "2":
          setView("week");
          break;
        case "3":
          setView("day");
          break;
        case "4":
          setView("agenda");
          break;
        case "n":
          if (hasWritableCalendar) {
            dispatchModal({ dateIso: anchorDate, type: "open-create-event" });
          }
          break;
      }
    },
    [
      anchorDate,
      clearSearch,
      contextMenuOpen,
      dispatchModal,
      focusSearch,
      goToday,
      hasWritableCalendar,
      isSearchActive,
      itemOpen,
      modalStatus,
      setView,
    ],
  );
}
