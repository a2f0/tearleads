import type { SecurityIncident } from "@tearleads/client-sdk";
import { ShieldCheckIcon } from "../../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
  MiniAppStatePanel,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppTable,
  MiniAppTableCell,
  MiniAppTableFrame,
  MiniAppTableRow,
} from "../../../components/mini-app/MiniAppTable";
import { GroupKeyRefusalBanner } from "../../../components/security-incidents/GroupKeyRefusalBanner";
import {
  getSecurityIncidentGuidance,
  getSecurityIncidentObjectKindLabel,
  getSecurityIncidentRecoveryGuidance,
  getSecurityIncidentRecoveryTone,
  listSecurityIncidentRecoveries,
  type SecurityIncidentRecovery,
  securityIncidentsStartOver,
  WRONG_KEYS_GUIDANCE,
} from "../../../components/security-incidents/securityIncidentGuidance";
import type { GroupKeyRefusalNotice } from "../../../stores/security-incidents/groupKeyRefusalNotices";
import { useSecurityIncidents } from "../../../stores/security-incidents/SecurityIncidentsProvider";
import { useGroupKeyRefusalNotices } from "../../../stores/security-incidents/useGroupKeyRefusalNotices";
import { formatMiniAppDateTime } from "../../../utils/formatMiniAppDate";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import { useIncidentItemName } from "./useIncidentItemName";

const columns = [
  { header: "Incident", id: "incident" },
  { header: "Object", id: "object" },
  { header: "Operation", id: "operation" },
  { header: "Last seen", id: "lastSeen" },
  { header: "Count", id: "count" },
];

function RestoreRecoveryActions() {
  const { openMiniApp } = useMiniAppBusActions();
  return (
    <>
      <MiniAppButton onClick={() => openMiniApp({ appId: "backup-restore" })}>
        Export Local Changes
      </MiniAppButton>
      <MiniAppButton
        onClick={() =>
          openMiniApp({ appId: "identity-manager", pathSegments: ["general"] })
        }
        variant="ghost"
      >
        Open Identity Manager
      </MiniAppButton>
    </>
  );
}

function RecoveryBanner({
  incidents,
  recovery,
}: {
  readonly incidents: ReadonlyArray<SecurityIncident>;
  readonly recovery: SecurityIncidentRecovery;
}) {
  const guidance = getSecurityIncidentRecoveryGuidance(recovery);
  return (
    <MiniAppNoticeBanner
      actions={
        securityIncidentsStartOver(recovery, incidents) ? (
          <RestoreRecoveryActions />
        ) : undefined
      }
      description={guidance.description}
      title={guidance.title}
      tone={getSecurityIncidentRecoveryTone(recovery)}
    />
  );
}

function IncidentRow({ incident }: { readonly incident: SecurityIncident }) {
  const guidance = getSecurityIncidentGuidance(incident);
  const itemName = useIncidentItemName(incident);
  return (
    <MiniAppTableRow>
      <MiniAppTableCell>
        <span className="system-monitor-security-incident">
          <strong>{guidance.title}</strong>
          <span>{guidance.explanation}</span>
        </span>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <span className="system-monitor-security-incident">
          <span>{getSecurityIncidentObjectKindLabel(incident.objectKind)}</span>
          {itemName ? <strong>{itemName}</strong> : null}
          {incident.objectId ? <code>{incident.objectId}</code> : null}
        </span>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <code>{incident.operation}</code>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <time
          dateTime={incident.lastDetectedAt}
          title={`First seen ${formatMiniAppDateTime(incident.detectedAt)}`}
        >
          {formatMiniAppDateTime(incident.lastDetectedAt)}
        </time>
      </MiniAppTableCell>
      <MiniAppTableCell>{incident.occurrenceCount}</MiniAppTableCell>
    </MiniAppTableRow>
  );
}

function SecurityIncidentList({
  incidents,
}: {
  readonly incidents: ReadonlyArray<SecurityIncident>;
}) {
  return (
    <div className="system-monitor-security">
      {listSecurityIncidentRecoveries(incidents).map((recovery) => (
        <RecoveryBanner
          incidents={incidents}
          key={recovery}
          recovery={recovery}
        />
      ))}
      <MiniAppTableFrame className="system-monitor-security-table">
        <MiniAppTable aria-label="Security incidents" columns={columns}>
          {incidents.map((incident) => (
            <IncidentRow incident={incident} key={incident.id} />
          ))}
        </MiniAppTable>
      </MiniAppTableFrame>
    </div>
  );
}

function SecurityIncidentLedger() {
  const state = useSecurityIncidents();
  switch (state.status) {
    case "loading":
      return <MiniAppStatePanel busy title="Reading security incidents" />;
    case "unavailable":
      return (
        <MiniAppStatePanel
          description="The local database is not open yet."
          title="Security incidents unavailable"
        />
      );
    case "ready":
      return state.incidents.length === 0 ? (
        <MiniAppStatePanel
          description="This device has not refused any data from the server."
          icon={<ShieldCheckIcon size={32} />}
          title="No security incidents"
        />
      ) : (
        <SecurityIncidentList incidents={state.incidents} />
      );
  }
}

/** Once for all of them: which notices and incidents may be about wrong keys. */
function useMayRememberWrongKeys(
  notices: ReadonlyArray<GroupKeyRefusalNotice>,
): boolean {
  const state = useSecurityIncidents();
  return (
    notices.some(({ member }) => member !== null) ||
    (state.status === "ready" &&
      listSecurityIncidentRecoveries(state.incidents).includes("report"))
  );
}

/**
 * The Security tab: the groups that keep an old key, and the verification
 * failures this device recorded in its local incident ledger, with what each
 * means and how to recover.
 */
export function SystemMonitorSecurity() {
  const notices = useGroupKeyRefusalNotices();
  const mayRememberWrongKeys = useMayRememberWrongKeys(notices);
  return (
    <>
      {notices.length > 0 || mayRememberWrongKeys ? (
        <div className="system-monitor-security">
          {notices.map((notice) => (
            <GroupKeyRefusalBanner key={notice.id} notices={[notice]} />
          ))}
          {mayRememberWrongKeys ? (
            <MiniAppNoticeBanner
              description={WRONG_KEYS_GUIDANCE.description}
              title={WRONG_KEYS_GUIDANCE.title}
              tone="info"
            />
          ) : null}
        </div>
      ) : null}
      <SecurityIncidentLedger />
    </>
  );
}
