import type { UserSession } from "@tearleads/client-sdk";
import { useContextMenuState } from "@tearleads/windowing";
import { useKeyboardListNavigation } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppTable,
  MiniAppTableFrame,
  useMiniAppCompactTableFrame,
} from "../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { useSessionTableColumns } from "./IdentityManagerSessionColumns";
import { SessionContextMenu } from "./IdentityManagerSessionContextMenu";
import { SessionTableBody } from "./IdentityManagerSessionTable";

// Only rendered for a session that can manage sessions — see
// IdentityManagerPrimaryScreen, which omits the section entirely when the user
// is not logged in rather than showing an empty shell inviting them to.
export function SessionsSection({
  handleEndSession,
  loadingSessions,
  mutatingSessionId,
  onOpenSessionDetail,
  sessionError,
  sessions,
}: {
  handleEndSession: (session: UserSession) => Promise<void>;
  loadingSessions: boolean;
  mutatingSessionId: string | null;
  onOpenSessionDetail: (sessionId: string) => void;
  sessionError: string | null;
  sessions: ReadonlyArray<UserSession>;
}) {
  const { compact, frameRef, rowHeight } = useMiniAppCompactTableFrame();
  const { columns, visibleColumnIds } = useSessionTableColumns(compact);
  const contextMenuState = useContextMenuState<string>();
  const keyboard = useKeyboardListNavigation({
    getItemKey: (session) => session.id,
    items: sessions,
    primary: true,
    rowHeight,
  });
  const contextMenuSession =
    sessions.find(
      (session) => session.id === contextMenuState.contextMenu?.id,
    ) ?? null;

  // The current session's log out has a dialog that says it runs.
  const endingSession = sessions.some(
    (session) => !session.isCurrent && session.id === mutatingSessionId,
  );

  return (
    <>
      <MiniAppSection className="identity-manager-sessions">
        <MiniAppSectionHeading>
          <h2>Active Sessions</h2>
        </MiniAppSectionHeading>
        {endingSession && (
          <MiniAppStatus busy>Logging out session...</MiniAppStatus>
        )}
        {sessionError && (
          <MiniAppStatus tone="error">{sessionError}</MiniAppStatus>
        )}
        <MiniAppTableFrame
          className={`identity-manager-session-table mini-app-table-frame--compact mini-app-table-frame--bleed mini-app-table-frame--edges${
            compact ? " mini-app-table-frame--two-line" : ""
          }`}
          ref={frameRef}
          style={getMiniAppVirtualFrameStyle(rowHeight)}
        >
          <MiniAppTable
            {...keyboard.containerProps}
            columns={columns}
            ref={keyboard.setContainerNode}
          >
            <SessionTableBody
              columnCount={columns.length}
              compact={compact}
              getKeyboardProps={(session, index) =>
                keyboard.getItemProps({
                  index,
                  key: session.id,
                  onActivate: () => onOpenSessionDetail(session.id),
                })
              }
              loadingSessions={loadingSessions}
              mutatingSessionId={mutatingSessionId}
              onOpenSessionDetail={onOpenSessionDetail}
              openSessionContextMenu={contextMenuState.openContextMenu}
              selectedSessionId={contextMenuState.contextMenu?.id ?? null}
              sessions={sessions}
              visibleColumnIds={visibleColumnIds}
            />
          </MiniAppTable>
        </MiniAppTableFrame>
      </MiniAppSection>
      <SessionContextMenu
        closeContextMenu={contextMenuState.closeContextMenu}
        handleEndSession={handleEndSession}
        mutatingSessionId={mutatingSessionId}
        onOpenSessionDetail={onOpenSessionDetail}
        position={contextMenuState.contextMenu?.position ?? null}
        session={contextMenuSession}
      />
    </>
  );
}
