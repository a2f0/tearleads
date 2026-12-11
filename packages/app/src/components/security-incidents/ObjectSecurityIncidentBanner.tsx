import type { SecurityIncident } from "@tearleads/client-sdk";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import { useOptionalSecurityIncidents } from "../../stores/security-incidents/SecurityIncidentsProvider";
import type { SecurityIncidentsState } from "../../stores/security-incidents/securityIncidentsState";
import { MiniAppButton, MiniAppNoticeBanner } from "../mini-app/MiniAppLayout";
import {
  getMostUrgentSecurityIncident,
  getSecurityIncidentGuidance,
  getSecurityIncidentRecoveryTone,
} from "./securityIncidentGuidance";

type BannerObjectKind = "container" | "document";

const OBJECT_NOUNS: Readonly<Record<BannerObjectKind, string>> = {
  container: "folder",
  document: "item",
};

/** The ledger's incidents about one folder or document, newest first. */
export function selectObjectSecurityIncidents(
  ledger: SecurityIncidentsState,
  objectKind: BannerObjectKind,
  objectId: string,
): ReadonlyArray<SecurityIncident> {
  if (ledger.status !== "ready") return [];
  return ledger.incidents.filter(
    (incident) =>
      incident.objectKind === objectKind && incident.objectId === objectId,
  );
}

/** Says that an item's own data failed verification, and where to read more. */
export function ObjectSecurityIncidentBannerView({
  incidents,
  objectKind,
  onOpenSecurity,
}: {
  readonly incidents: ReadonlyArray<SecurityIncident>;
  readonly objectKind: BannerObjectKind;
  readonly onOpenSecurity: () => void;
}) {
  const incident = getMostUrgentSecurityIncident(incidents);
  if (!incident) return null;
  const guidance = getSecurityIncidentGuidance(incident.code);
  const others = incidents.length - 1;
  const noun = OBJECT_NOUNS[objectKind];
  const more =
    others === 0
      ? ""
      : ` ${others} more ${others === 1 ? "incident names" : "incidents name"} this ${noun}.`;
  return (
    <MiniAppNoticeBanner
      actions={
        <MiniAppButton onClick={onOpenSecurity} variant="ghost">
          Open Security
        </MiniAppButton>
      }
      description={`${guidance.explanation}${more}`}
      title={`Security incident on this ${noun}: ${guidance.title}`}
      tone={getSecurityIncidentRecoveryTone(guidance.recovery)}
    />
  );
}

/**
 * Shown on a folder or document the local ledger names, so a user who opens
 * an affected item learns why it may not sync. `objectId` is the server id the
 * SDK records, or the local id of an item the server never assigned one.
 */
export function ObjectSecurityIncidentBanner({
  objectId,
  objectKind,
}: {
  readonly objectId: string;
  readonly objectKind: BannerObjectKind;
}) {
  const ledger = useOptionalSecurityIncidents();
  const incidents = ledger
    ? selectObjectSecurityIncidents(ledger, objectKind, objectId)
    : [];
  return incidents.length > 0 ? (
    <OpenableObjectSecurityIncidentBanner
      incidents={incidents}
      objectKind={objectKind}
    />
  ) : null;
}

/** Mounted only with incidents to show, so it needs the shell's navigation. */
function OpenableObjectSecurityIncidentBanner({
  incidents,
  objectKind,
}: {
  readonly incidents: ReadonlyArray<SecurityIncident>;
  readonly objectKind: BannerObjectKind;
}) {
  const { openMiniApp } = useAppNavigationActions();
  return (
    <ObjectSecurityIncidentBannerView
      incidents={incidents}
      objectKind={objectKind}
      onOpenSecurity={() =>
        openMiniApp({ appId: "system-monitor", pathSegments: ["security"] })
      }
    />
  );
}

/** A document's banner: the SDK names it by server id, else by local id. */
export function DocumentSecurityIncidentBanner({
  document,
}: {
  readonly document: {
    readonly documentId: string | null;
    readonly id: string;
  };
}) {
  return (
    <ObjectSecurityIncidentBanner
      objectId={document.documentId ?? document.id}
      objectKind="document"
    />
  );
}
