import {
  CalendarContextMenuLayer,
  type CalendarContextMenuState,
} from "./context-menu/CalendarContextMenu";
import type { CalendarController } from "./hooks/useCalendarController";
import { CalendarEventModalHost } from "./modal/CalendarEventModal";
import { CalendarImportModal } from "./modal/CalendarImportModal";
import { CalendarManageModalHost } from "./modal/CalendarManageModal";

export function CalendarOverlays(params: {
  readonly canCreateCalendar: boolean;
  readonly closeContextMenu: () => void;
  readonly contextMenu: CalendarContextMenuState | null;
  readonly controller: CalendarController;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly hasWritableCalendar: boolean;
  readonly onCreateCalendar: () => void;
  readonly onCreateEventAt: (dateIso: string, startTime: string | null) => void;
}) {
  const {
    canCreateCalendar,
    closeContextMenu,
    contextMenu,
    controller,
    dispatchModal,
    hasWritableCalendar,
    onCreateCalendar,
    onCreateEventAt,
  } = params;
  const { modal, nextModalOpId, revealCalendar } = controller;

  return (
    <>
      <CalendarContextMenuLayer
        canCreateCalendar={canCreateCalendar}
        closeContextMenu={closeContextMenu}
        contextMenu={contextMenu}
        hasWritableCalendar={hasWritableCalendar}
        modalOpen={modal.status !== "closed"}
        onCreateCalendar={onCreateCalendar}
        onCreateEvent={onCreateEventAt}
      />
      <CalendarEventModalHost
        dispatchModal={dispatchModal}
        hiddenCalendarSet={controller.hiddenCalendarSet}
        modal={modal}
        nextModalOpId={nextModalOpId}
        onOpenInExplorer={controller.openDocumentInExplorer}
        onRevealCalendar={revealCalendar}
        writableCalendars={controller.writableCalendars}
      />
      <CalendarManageModalHost
        defaultFolderId={controller.defaultFolderId}
        dispatchModal={dispatchModal}
        folderOptions={controller.writableFolderOptions}
        modal={modal}
        nextModalOpId={nextModalOpId}
        onOpenInExplorer={controller.openDocumentInExplorer}
      />
      {modal.status === "importing-ics" ? (
        <CalendarImportModal
          defaultFolderId={controller.defaultFolderId}
          dispatchModal={dispatchModal}
          folderOptions={controller.writableFolderOptions}
          hiddenCalendarSet={controller.hiddenCalendarSet}
          nextModalOpId={nextModalOpId}
          onRevealCalendar={revealCalendar}
          phase={modal.phase}
          writableCalendars={controller.writableCalendars}
        />
      ) : null}
    </>
  );
}
