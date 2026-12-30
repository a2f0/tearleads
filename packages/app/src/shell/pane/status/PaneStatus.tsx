import {
  MiniAppInfoRow,
  MiniAppInfoTable,
} from "../../../components/mini-app/MiniAppTable";
import { useNetworkModeContextMenu } from "../../../components/shared/NetworkModeContextMenu";
import {
  formatStatusEventCount,
  STATUS_LABELS,
  useSystemStatusSnapshot,
} from "./useSystemStatusSnapshot";

export function PaneStatus() {
  const status = useSystemStatusSnapshot();
  const networkContextMenu = useNetworkModeContextMenu();

  return (
    <section
      aria-label="System status"
      className="pane-content"
      onContextMenu={networkContextMenu.handleContextMenu}
    >
      <MiniAppInfoTable className="mini-app-info-table--borderless mini-app-info-table--pinned">
        <tbody>
          <MiniAppInfoRow label={STATUS_LABELS.sqliteWorker}>
            {status.sqliteWorker}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={STATUS_LABELS.id}>{status.id}</MiniAppInfoRow>
          <MiniAppInfoRow label={STATUS_LABELS.publicKey}>
            {status.publicKey}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={STATUS_LABELS.userId}>
            {status.userId}
          </MiniAppInfoRow>
          {status.peerUserId === null ? null : (
            <MiniAppInfoRow label={STATUS_LABELS.peerUserId}>
              {status.peerUserId}
            </MiniAppInfoRow>
          )}
          <MiniAppInfoRow label={STATUS_LABELS.session}>
            {status.session}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={STATUS_LABELS.network}>
            {status.network}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={STATUS_LABELS.ws}>{status.ws}</MiniAppInfoRow>
          {status.transparency == null ? null : (
            <MiniAppInfoRow label={STATUS_LABELS.transparency}>
              {status.transparency}
            </MiniAppInfoRow>
          )}
          <MiniAppInfoRow label={STATUS_LABELS.events}>
            {formatStatusEventCount(status.events.length)}
          </MiniAppInfoRow>
        </tbody>
      </MiniAppInfoTable>
      {networkContextMenu.contextMenu}
    </section>
  );
}
