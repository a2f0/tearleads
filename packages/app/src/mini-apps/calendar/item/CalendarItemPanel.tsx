import type { CalendarItemRow } from "@tearleads/client-sdk";
import {
  MiniAppPanel,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { CalendarStatusBanner } from "../CalendarStatusBanner";
import type { CalendarController } from "../hooks/useCalendarController";
import { CALENDAR_LABELS } from "../labels";
import { canEditCalendarItem } from "../model/calendarModalMachine";
import { CalendarItemDetail } from "./CalendarItemDetail";

/** The open item in the calendar's place, or what its link is waiting for. */
export function CalendarItemPanel({
  controller,
  onEditItem,
}: {
  readonly controller: CalendarController;
  readonly onEditItem: (item: CalendarItemRow, occurrenceDate: string) => void;
}) {
  const { openItem } = controller;
  if (openItem.status !== "open") {
    return (
      <MiniAppPanel className="calendar-main">
        <CalendarStatusBanner controller={controller} />
        {openItem.status === "failed" ? null : (
          <MiniAppStatus>
            {openItem.status === "downloading"
              ? CALENDAR_LABELS.itemNotDownloaded
              : CALENDAR_LABELS.itemLoading}
          </MiniAppStatus>
        )}
      </MiniAppPanel>
    );
  }
  const { item, occurrenceDate } = openItem;
  const source = controller.sourcesByLocalId.get(item.localId) ?? null;
  return (
    <MiniAppPanel scroll>
      <CalendarItemDetail
        focusOnOpen={controller.focusOnOpen}
        item={item}
        key={`${item.localId}:${item.itemKey}:${occurrenceDate}`}
        occurrenceDate={occurrenceDate}
        onEdit={
          canEditCalendarItem(item, source)
            ? () => onEditItem(item, occurrenceDate)
            : undefined
        }
        onOpenInExplorer={controller.openDocumentInExplorer}
        source={source}
      />
    </MiniAppPanel>
  );
}
