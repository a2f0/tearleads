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
import { useEngineSyncStatus } from "../../../providers/engine/useEngineSlice";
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

function SecurityIncidentTable({
  incidents,
}: {
  readonly incidents: ReadonlyArray<SecurityIncident>;
}) {
  return (
    <MiniAppTableFrame className="system-monitor-security-table">
      <MiniAppTable aria-label="Security incidents" columns={columns}>
        {incidents.map((incident) => (
          <IncidentRow incident={incident} key={incident.id} />
        ))}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}

/** What the tab says while it has no incident to list. */
function NoIncidentsPanel({
  status,
}: {
  readonly status: ReturnType<typeof useSecurityIncidents>["status"];
}) {
  switch (status) {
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
      return (
        <MiniAppStatePanel
          description="This device has not refused any data from the server."
          icon={<ShieldCheckIcon size={32} />}
          title="No security incidents"
        />
      );
  }
}

function TransparencyFreshnessBanner({
  syncStatus,
}: {
  readonly syncStatus: ReturnType<typeof useEngineSyncStatus>;
}) {
  const status = syncStatus?.transparencyFreshnessStatus;
  if (status === "degraded") {
    const logs = syncStatus?.transparencyDegradedLogIds ?? [];
    const scope = logs.length > 0 ? ` (${logs.join(", ")})` : "";
    return (
      <MiniAppNoticeBanner
        description={`Writes continue and reads proceed, but transparency witness coverage is more than 15 minutes behind${scope}. Online key-seeding reads will pause if witnesses lag past 24 hours.`}
        title="Transparency witness freshness degraded"
        tone="warning"
      />
    );
  }
  if (status === "expired") {
    const detail = syncStatus?.transparencyFreshnessError;
    return (
      <MiniAppNoticeBanner
        description={
          detail
            ? `Online key-seeding reads are paused because transparency witness freshness exceeded 24 hours (${detail}). Offline reads continue uninterrupted.`
            : "Online key-seeding reads are paused because transparency witness freshness exceeded 24 hours. Offline reads continue uninterrupted."
        }
        title="Transparency witness freshness expired"
        tone="error"
      />
    );
  }
  return null;
}

/**
 * The Security tab: the groups that keep an old key, and the verification
 * failures this device recorded in its local incident ledger, with what each
 * means and how to recover. The way out of wrong keys comes once, below the
 * recoveries: they are more urgent, and one of them leads to it.
 */
export function SystemMonitorSecurity() {
  const notices = useGroupKeyRefusalNotices();
  const syncStatus = useEngineSyncStatus();
  const state = useSecurityIncidents();
  const incidents = state.status === "ready" ? state.incidents : [];
  const recoveries = listSecurityIncidentRecoveries(incidents);
  const hasFreshnessNotice =
    syncStatus?.transparencyFreshnessStatus === "degraded" ||
    syncStatus?.transparencyFreshnessStatus === "expired";
  const mayRememberWrongKeys =
    notices.some(({ member }) => member !== null) ||
    recoveries.includes("report");
  return (
    <>
      {hasFreshnessNotice || notices.length > 0 || incidents.length > 0 ? (
        <div className="system-monitor-security">
          <TransparencyFreshnessBanner syncStatus={syncStatus} />
          {notices.map((notice) => (
            <GroupKeyRefusalBanner
              key={notice.id}
              notices={[notice]}
              shownIn="securityTab"
            />
          ))}
          {recoveries.map((recovery) => (
            <RecoveryBanner
              incidents={incidents}
              key={recovery}
              recovery={recovery}
            />
          ))}
          {mayRememberWrongKeys ? (
            <MiniAppNoticeBanner
              description={WRONG_KEYS_GUIDANCE.description}
              title={WRONG_KEYS_GUIDANCE.title}
              tone="info"
            />
          ) : null}
          {incidents.length > 0 ? (
            <SecurityIncidentTable incidents={incidents} />
          ) : null}
        </div>
      ) : null}
      {incidents.length === 0 ? (
        <NoIncidentsPanel status={state.status} />
      ) : null}
    </>
  );
}
