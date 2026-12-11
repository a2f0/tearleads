import type { SecurityIncident } from "@tearleads/client-sdk";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
} from "../../components/mini-app/MiniAppLayout";
import {
  getMostUrgentSecurityIncident,
  getSecurityIncidentGuidance,
  getSecurityIncidentRecoveryGuidance,
  getSecurityIncidentRecoveryTone,
} from "../../components/security-incidents/securityIncidentGuidance";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import { useSecurityIncidentAlert } from "../../stores/security-incidents/SecurityIncidentsProvider";
import "./SecurityIncidentPaneBanner.css";

/** The alert for incidents detected since the last dismissal. */
export function SecurityIncidentPaneBannerView({
  hidden = false,
  incidents,
  onDismiss,
  onOpenSecurity,
}: {
  readonly hidden?: boolean;
  readonly incidents: ReadonlyArray<SecurityIncident>;
  readonly onDismiss: () => void;
  readonly onOpenSecurity: () => void;
}) {
  const incident = getMostUrgentSecurityIncident(incidents);
  if (!incident) return null;
  const { recovery } = getSecurityIncidentGuidance(incident.code);
  return (
    <div className="security-incident-pane-banner" hidden={hidden}>
      <MiniAppNoticeBanner
        actions={
          <MiniAppButton onClick={onOpenSecurity}>Open Security</MiniAppButton>
        }
        description={getSecurityIncidentRecoveryGuidance(recovery).title}
        onDismiss={onDismiss}
        title={
          incidents.length === 1
            ? "Security incident detected"
            : `${incidents.length} security incidents detected`
        }
        tone={getSecurityIncidentRecoveryTone(recovery)}
      />
    </div>
  );
}

/**
 * Docked above the taskbar in both shells when this device records a new
 * security incident, wherever the user is working. Dismissing it, or opening
 * the Security tab from it, marks every incident so far as seen for this
 * identity; a later detection, including a repeat, raises it again.
 */
export function SecurityIncidentPaneBanner({
  hidden = false,
}: {
  readonly hidden?: boolean;
}) {
  const { acknowledge, incidents } = useSecurityIncidentAlert();
  const { openMiniApp } = useAppNavigationActions();
  return (
    <SecurityIncidentPaneBannerView
      hidden={hidden}
      incidents={incidents}
      onDismiss={acknowledge}
      onOpenSecurity={() => {
        acknowledge();
        openMiniApp({ appId: "system-monitor", pathSegments: ["security"] });
      }}
    />
  );
}
