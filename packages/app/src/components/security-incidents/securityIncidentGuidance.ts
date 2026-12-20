import type {
  SecurityIncident,
  SecurityIncidentObjectKind,
} from "@tearleads/client-sdk";
import type { MiniAppNoticeBannerTone } from "../mini-app/MiniAppLayout";

/**
 * What a user can do about an incident:
 * - `copy`: this device stopped sending an item that the server had connected
 *   to somebody else's. Its text is still here and can be saved as a copy.
 * - `restore`: the server served state behind what this device verified,
 *   which an honest server does only after a restore from a backup. The device
 *   is stranded until its local database is purged.
 * - `report`: data failed verification and was refused. The device kept its
 *   verified copy and continues once the server's data is repaired.
 * - `update`: a newer app version recorded a code this version does not know.
 */
export type SecurityIncidentRecovery = "copy" | "report" | "restore" | "update";

/** What an incident's guidance depends on. */
type SecurityIncidentCause = Pick<SecurityIncident, "code"> &
  Partial<Pick<SecurityIncident, "operation">>;

export interface SecurityIncidentGuidance {
  readonly explanation: string;
  readonly recovery: SecurityIncidentRecovery;
  readonly title: string;
}

const INCIDENT_GUIDANCE: Readonly<
  Record<SecurityIncident["code"], SecurityIncidentGuidance>
> = {
  duplicate_entry: {
    explanation: "The server listed the same signed entry more than once.",
    recovery: "report",
    title: "Duplicate entry",
  },
  equivocation: {
    explanation:
      "The server showed a different signed state at a point this device had already verified.",
    recovery: "restore",
    title: "Conflicting history",
  },
  hash_mismatch: {
    explanation:
      "Data from the server did not match the hash it was signed under.",
    recovery: "report",
    title: "Hash mismatch",
  },
  invalid_domain: {
    explanation: "A signature was made for a different purpose than its use.",
    recovery: "report",
    title: "Wrong signature domain",
  },
  invalid_shape: {
    explanation: "The server sent data that is not well-formed.",
    recovery: "report",
    title: "Malformed data",
  },
  key_epoch_reuse: {
    explanation:
      "The server presented a second key for a key epoch that already had one.",
    recovery: "report",
    title: "Key epoch reused",
  },
  missing_dependency: {
    explanation: "Signed data cited something the server did not provide.",
    recovery: "report",
    title: "Missing dependency",
  },
  object_mismatch: {
    explanation:
      "Signed data names a different object than the one it was served for.",
    recovery: "report",
    title: "Wrong object",
  },
  rollback: {
    explanation:
      "The server served a state older than one this device already verified.",
    recovery: "restore",
    title: "Rollback",
  },
  signature_mismatch: {
    explanation: "A signature did not verify.",
    recovery: "report",
    title: "Bad signature",
  },
  signer_mismatch: {
    explanation: "Data was signed by a different key than the one expected.",
    recovery: "report",
    title: "Unexpected signer",
  },
  stale_predecessor: {
    explanation: "Signed data extends a state older than the current one.",
    recovery: "report",
    title: "Stale predecessor",
  },
  unauthorized: {
    explanation:
      "A change was signed by someone without permission to make it.",
    recovery: "report",
    title: "Unauthorized change",
  },
  unrecognized_verification_code: {
    explanation: "A newer version of the app recorded this incident.",
    recovery: "update",
    title: "Unrecognized incident",
  },
};

/** Incidents whose operation says more than their code does. */
const OPERATION_GUIDANCE: ReadonlyMap<string, SecurityIncidentGuidance> =
  new Map([
    [
      "document.adoption.verify signer_mismatch",
      {
        explanation:
          "The server had connected this item to one that somebody else created. This device has stopped sending it, and your text is still here. That person may have been able to read what was sent before.",
        recovery: "copy",
        title: "Connected to somebody else's item",
      },
    ],
  ]);

export function getSecurityIncidentGuidance({
  code,
  operation,
}: SecurityIncidentCause): SecurityIncidentGuidance {
  return (
    OPERATION_GUIDANCE.get(`${operation} ${code}`) ?? INCIDENT_GUIDANCE[code]
  );
}

export interface SecurityIncidentRecoveryGuidance {
  readonly description: string;
  readonly title: string;
}

const RECOVERY_GUIDANCE: Readonly<
  Record<SecurityIncidentRecovery, SecurityIncidentRecoveryGuidance>
> = {
  copy: {
    description:
      "Open the item and save it as a copy: the copy syncs as a new item of your own, and you can then discard the old one. The server may have been tampered with, so also report this to whoever runs it.",
    title: "An item needs to be saved as a copy",
  },
  report: {
    description:
      "This device refused the data and kept the copy it had verified. The server's storage may be damaged or tampered with, so report it to whoever runs your server. Once the data is repaired there, this device continues on its own.",
    title: "Data failed verification",
  },
  restore: {
    description:
      "An honest server serves this only after it was restored from a backup, so ask whoever runs your server whether that happened. This device will not write over what it verified, so edits to the affected items stay here. If they confirm a restore, export your local changes, then remove this identity in Identity Manager and restore it from your recovery key. That clears this device's checkpoints, unsent edits, and incident history. If they did not restore, report it as possible tampering and keep this device as it is: its checkpoints are what detected it.",
    title: "Server state went backwards",
  },
  update: {
    description:
      "Update the app to see what these incidents mean and how to recover.",
    title: "Incidents from a newer app",
  },
};

/** Most urgent first: what may have been read, then a stranded device. */
const RECOVERY_ORDER: ReadonlyArray<SecurityIncidentRecovery> = [
  "copy",
  "restore",
  "report",
  "update",
];

export function getSecurityIncidentRecoveryGuidance(
  recovery: SecurityIncidentRecovery,
): SecurityIncidentRecoveryGuidance {
  return RECOVERY_GUIDANCE[recovery];
}

const RECOVERY_TONES: Readonly<
  Record<SecurityIncidentRecovery, MiniAppNoticeBannerTone>
> = {
  copy: "error",
  report: "warning",
  restore: "error",
  update: "info",
};

export function getSecurityIncidentRecoveryTone(
  recovery: SecurityIncidentRecovery,
): MiniAppNoticeBannerTone {
  return RECOVERY_TONES[recovery];
}

/** The recoveries the given incidents call for, most urgent first. */
export function listSecurityIncidentRecoveries(
  incidents: ReadonlyArray<SecurityIncidentCause>,
): ReadonlyArray<SecurityIncidentRecovery> {
  const needed = new Set(
    incidents.map((incident) => getSecurityIncidentGuidance(incident).recovery),
  );
  return RECOVERY_ORDER.filter((recovery) => needed.has(recovery));
}

/**
 * The incident to lead with: the first, in the given (newest first) order, of
 * those calling for the most urgent recovery. Null when there are none.
 */
export function getMostUrgentSecurityIncident<T extends SecurityIncidentCause>(
  incidents: ReadonlyArray<T>,
): T | null {
  const [recovery] = listSecurityIncidentRecoveries(incidents);
  return (
    incidents.find(
      (incident) => getSecurityIncidentGuidance(incident).recovery === recovery,
    ) ?? null
  );
}

const OBJECT_KIND_LABELS: Readonly<Record<SecurityIncidentObjectKind, string>> =
  {
    blob: "Attachment",
    container: "Folder",
    document: "Document",
    principal: "Organization, member, or group",
    unknown: "Unknown",
    user: "User",
  };

export function getSecurityIncidentObjectKindLabel(
  kind: SecurityIncidentObjectKind,
): string {
  return OBJECT_KIND_LABELS[kind];
}
