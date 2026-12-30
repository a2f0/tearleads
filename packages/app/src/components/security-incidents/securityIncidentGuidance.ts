import type {
  SecurityIncident,
  SecurityIncidentObjectKind,
} from "@tearleads/client-sdk";
import type { MiniAppNoticeBannerTone } from "../mini-app/MiniAppLayout";

/**
 * What a user can do about an incident:
 * - `disclosed`: this device once accepted false data, so what the user wrote
 *   there may have been read.
 * - `copy`: this device stopped sending an item that the server had connected
 *   to somebody else's. Its text is still here and can be saved as a copy.
 * - `restore`: the server served state behind what this device verified,
 *   which an honest server does only after a restore from a backup. The device
 *   is stranded until its local database is purged.
 * - `followed`: a backup that was restored here says something else than the
 *   server. Anybody can have written the file, so this device follows the server.
 * - `recovered`: the server served an older content-key epoch for a document
 *   than this device had seen (e.g. after a server database restore); active
 *   writers re-encrypted under current folder keys and kept syncing.
 * - `report`: data failed verification and was refused. The device kept its
 *   verified copy and continues once the server's data is repaired, unless it
 *   remembers wrong keys for somebody ({@link WRONG_KEYS_GUIDANCE}).
 * - `update`: a newer app version recorded a code this version does not know.
 */
export type SecurityIncidentRecovery =
  | "copy"
  | "disclosed"
  | "followed"
  | "recovered"
  | "report"
  | "restore"
  | "update";

/** What tells incidents apart that need different guidance. */
type SecurityIncidentKind = Pick<SecurityIncident, "code" | "operation"> &
  Partial<Pick<SecurityIncident, "evidenceHashes" | "objectKind">>;

export interface SecurityIncidentGuidance {
  readonly explanation: string;
  readonly recovery: SecurityIncidentRecovery;
  /** Whether the explanation asks to export and to restore the identity. */
  readonly startsOver?: true;
  readonly title: string;
}

const guidanceFor =
  (recovery: SecurityIncidentRecovery) =>
  (title: string, explanation: string): SecurityIncidentGuidance => ({
    explanation,
    recovery,
    title,
  });

/** What to say if this device used something false for a while. */
const acceptedFalseData = guidanceFor("disclosed");

/** What to say if this device refused data and kept its copy. */
const refusedData = guidanceFor("report");

/** What to say if a restored backup and the server disagree. */
const followedServer = guidanceFor("followed");

/** What to say if a server content-key rewind recovered forward automatically. */
const recoveredForward = guidanceFor("recovered");

/** What to say if the server served state incompatible with what this device verified. */
const restoreRequired = guidanceFor("restore");

/** What to say if a newer app version recorded an unknown code. */
const updateRequired = guidanceFor("update");

const INCIDENT_GUIDANCE: Readonly<
  Record<SecurityIncident["code"], SecurityIncidentGuidance>
> = {
  duplicate_entry: refusedData(
    "Duplicate entry",
    "The server listed the same signed entry more than once.",
  ),
  equivocation: restoreRequired(
    "Conflicting history",
    "The server showed a different signed state at a point this device had already verified.",
  ),
  hash_mismatch: refusedData(
    "Hash mismatch",
    "Data from the server did not match the hash it was signed under.",
  ),
  invalid_domain: refusedData(
    "Wrong signature domain",
    "A signature was made for a different purpose than its use.",
  ),
  invalid_shape: refusedData(
    "Malformed data",
    "The server sent data that is not well-formed.",
  ),
  key_epoch_reuse: refusedData(
    "Key epoch reused",
    "The server presented a second key for a key epoch that already had one.",
  ),
  missing_dependency: refusedData(
    "Missing dependency",
    "Signed data cited something the server did not provide.",
  ),
  object_mismatch: refusedData(
    "Wrong object",
    "Signed data names a different object than the one it was served for.",
  ),
  rollback: restoreRequired(
    "Rollback",
    "The server served a state older than one this device already verified.",
  ),
  signature_mismatch: refusedData(
    "Bad signature",
    "A signature did not verify.",
  ),
  signer_mismatch: refusedData(
    "Unexpected signer",
    "Data was signed by a different key than the one expected.",
  ),
  stale_predecessor: refusedData(
    "Stale predecessor",
    "Signed data extends a state older than the current one.",
  ),
  unauthorized: refusedData(
    "Unauthorized change",
    "A change was signed by someone without permission to make it.",
  ),
  unrecognized_verification_code: updateRequired(
    "Unrecognized incident",
    "A newer version of the app recorded this incident.",
  ),
};

/** The operations that the engine names when the code alone does not tell what to do. */
const OPERATION_GUIDANCE: ReadonlyMap<string, SecurityIncidentGuidance> =
  new Map(
    Object.entries<SecurityIncidentGuidance>({
      "backup.checkpoint": followedServer(
        "Server and backup disagree",
        "A backup that was restored on this device had another state of this item, or a later one, than the server shows. This device uses what the server shows.",
      ),
      "container.deletion.verify": refusedData(
        "False deletion refused",
        "The server says that this folder was deleted, but its proof is not valid. This device did not accept it, so the change that it was making to a group was not made.",
      ),
      "document.content_key_rewind": recoveredForward(
        "Document key epoch rewound",
        "The server served an older content-key epoch for this document than this device had seen, as happens after a database restore. Active writers re-encrypt the document under the current folder keys and keep syncing; confirm with whoever runs the server whether a restore happened, or report possible tampering.",
      ),
      "document.deletion": refusedData(
        "False deletion refused",
        "The server says that this document was deleted, but its proof contradicts what this device has verified. This device keeps its copy. You can still read and edit it here, but it no longer syncs.",
      ),
      "group.accepted": acceptedFalseData(
        "False group accepted",
        "This device had accepted a false version of this group and no longer uses it. Changes you made here in folders shared with the group may not have been sent. First copy them somewhere else. Then remove this identity in Identity Manager and restore it from your recovery key.",
      ),
      "organization.accepted": acceptedFalseData(
        "False organization accepted",
        "The server passed this off as part of another organization, and this device had accepted that. It uses the true one again.",
      ),
      "organization.founder": refusedData(
        "Folder not from this organization",
        "The server offered a folder as part of an organization, but the organization's founder did not make it. This device does not use or show the folder.",
      ),
      "organization.undecided": {
        ...acceptedFalseData(
          "Two organizations",
          "The server placed this in two organizations, and this device cannot tell which is the true one. It uses neither and keeps your edits here. To use it again once the server has been looked into, export your local changes, then remove this identity in Identity Manager and restore it from your recovery key.",
        ),
        startsOver: true,
      },
    }),
  );

/** Incidents that only their operation and code together explain. */
const FOREIGN_ITEM_GUIDANCE: ReadonlyMap<string, SecurityIncidentGuidance> =
  new Map(
    Object.entries<SecurityIncidentGuidance>({
      "document.adoption.verify signer_mismatch": {
        explanation:
          "The server had connected this item to one that somebody else created. This device has stopped sending it, and your text is still here. That person may have been able to read what was sent before.",
        recovery: "copy",
        title: "Connected to somebody else's item",
      },
    }),
  );

/** What to say if this device refused the keys that the server has for a person. */
const REFUSED_KEYS_GUIDANCE = refusedData(
  "Person's keys refused",
  "What the server sent about this person's devices does not fit the keys that this device remembers for them.",
);

/** The background renewal of a group's key, and any change that needs a person's keys. */
const KEY_READING_OPERATIONS: ReadonlySet<string> = new Set([
  "container.recipient.verify",
  "organization.group.add_user",
  "principal.group.rotate",
]);

function isRefusedKeys(incident: SecurityIncidentKind): boolean {
  return (
    KEY_READING_OPERATIONS.has(incident.operation) &&
    incident.objectKind === "user" &&
    incident.code === "object_mismatch"
  );
}

const TRANSPARENCY_ROLLBACK_GUIDANCE = restoreRequired(
  "Transparency log went backwards",
  "The server served a transparency log checkpoint older than one this device already verified. An honest server does this only after a database restore (which requires a log rotation); otherwise this indicates rollback tampering.",
);

const TRANSPARENCY_EQUIVOCATION_GUIDANCE = restoreRequired(
  "Conflicting transparency log history",
  "The server signed two conflicting transparency log checkpoints for the same tree size, or failed a consistency proof against this device's verified checkpoint. Report this as log equivocation tampering.",
);

const TRANSPARENCY_PROOF_REFUSED_GUIDANCE = refusedData(
  "Transparency proof refused",
  "Data from the server did not carry a valid inclusion or consistency proof in the pinned transparency log. This device refused it and kept its verified state.",
);

/**
 * Operation tags recorded by `tearleads-engine` transparency enforcement
 * (`TransparencyRouteKind::operation_tag` and `transparency_gate`).
 */
const TRANSPARENCY_OPERATIONS: ReadonlySet<string> = new Set([
  "auth.register",
  "auth.user_identity",
  "sync.attachments",
  "sync.containers",
  "sync.device_state",
  "sync.documents",
  "sync.policy",
  "sync.user_identity",
]);

const TRANSPARENCY_EVIDENCE_LOG_ID_KEY = "logId";

function isTransparencyIncident(incident: SecurityIncidentKind): boolean {
  if (incident.objectKind !== "unknown") return false;
  const hashes = incident.evidenceHashes;
  const logId =
    hashes && Object.hasOwn(hashes, TRANSPARENCY_EVIDENCE_LOG_ID_KEY)
      ? hashes[TRANSPARENCY_EVIDENCE_LOG_ID_KEY]
      : undefined;
  if (typeof logId === "string" && logId.length > 0) return true;
  return TRANSPARENCY_OPERATIONS.has(incident.operation);
}

function getTransparencyIncidentGuidance(
  incident: SecurityIncidentKind,
): SecurityIncidentGuidance | null {
  if (!isTransparencyIncident(incident)) return null;
  if (incident.code === "rollback") return TRANSPARENCY_ROLLBACK_GUIDANCE;
  if (incident.code === "equivocation" || incident.code === "hash_mismatch") {
    return TRANSPARENCY_EQUIVOCATION_GUIDANCE;
  }
  return TRANSPARENCY_PROOF_REFUSED_GUIDANCE;
}

export function getSecurityIncidentGuidance(
  incident: SecurityIncidentKind,
): SecurityIncidentGuidance {
  const { code, operation } = incident;
  if (isRefusedKeys(incident)) return REFUSED_KEYS_GUIDANCE;
  return (
    getTransparencyIncidentGuidance(incident) ??
    OPERATION_GUIDANCE.get(operation) ??
    FOREIGN_ITEM_GUIDANCE.get(`${operation} ${code}`) ??
    INCIDENT_GUIDANCE[code]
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
  disclosed: {
    description:
      "What you wrote in the affected items meanwhile may have been readable to whoever controls your server, and that cannot be taken back. Change any passwords or other secrets you wrote there. Those changes may also be missing on your other devices, so check the items and make them again if needed. Report this as tampering to someone you trust to look into the server.",
    title: "Your changes may have been read",
  },
  report: {
    description:
      "This device refused the data and kept the copy it had verified. The server's storage may be damaged or tampered with, so report it to whoever runs your server. Once the data is repaired there, this device continues on its own, unless it remembers wrong keys for somebody. If it reports that the server state went backwards instead, it had accepted the false data earlier: follow the steps shown for that.",
    title: "Data failed verification",
  },
  followed: {
    description:
      "Nothing is blocked, and your edits are sent. If somebody else gave you the backup, the file may be wrong. If you made it yourself, the server may show an older state: either it was restored from a backup, or it is hiding later changes, such as the removal of a person from a group. Ask whoever runs your server. Until you know, check who is in a group before you share something new with it.",
    title: "A restored backup says something else",
  },
  recovered: {
    description:
      "Nothing is blocked, and your edits are sent. The server served an older content-key epoch for an affected item than this device had seen, as happens after a server database restore. This device kept syncing under the current folder keys. Ask whoever runs your server whether a restore happened; if not, report possible tampering.",
    title: "Server key epoch went backwards",
  },
  restore: {
    description:
      "An honest server serves this only after it was restored from a backup, or if this device accepted false data earlier that has since been repaired, so ask whoever runs your server whether either happened. This device will not write over what it verified, so edits to the affected items stay here. If they confirm one, export your local changes, then remove this identity in Identity Manager and restore it from your recovery key. That clears this device's checkpoints, unsent edits, and incident history. If they confirm neither, report it as possible tampering and keep this device as it is: its checkpoints are what detected it.",
    title: "Server state went backwards",
  },
  update: {
    description:
      "Update the app to see what these incidents mean and how to recover.",
    title: "Incidents from a newer app",
  },
};

/**
 * The way out for a device that remembers wrong keys for somebody. It never
 * replaces them by itself. Neither the engine nor the app can tell this from a
 * server that sends wrong keys now, so the text begins with how to recognize it.
 */
export const WRONG_KEYS_GUIDANCE: SecurityIncidentRecoveryGuidance = {
  description:
    "The server may be in order again while this device still refuses to change a group and says “user device state does not belong to the pinned root identity”. Then it remembers wrong keys for a member, and that does not go away by itself. First, ask the member for their identity link through a trusted channel and verify it on this device: if the wrong keys were only observed automatically, verifying their link replaces them without deleting local data. If verifying the link fails or no link is available, start over on this device. Have your recovery key at hand, and copy changes that have not been sent to somewhere outside the app. Then choose “Destroy Key Pair” in Identity Manager and restore this identity from your recovery key. Do not restore a backup made on this device. It contains the wrong keys. At the end, remove this device's old entry under Devices in Identity Manager. Your other devices stay signed in.",
  title: "If changes to a group keep failing",
};

/** Most urgent first: what got out, an item to save, a stranded device, a doubt, refused data. */
const RECOVERY_ORDER: ReadonlyArray<SecurityIncidentRecovery> = [
  "disclosed",
  "copy",
  "restore",
  "followed",
  "recovered",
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
  disclosed: "error",
  followed: "warning",
  recovered: "warning",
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
  incidents: ReadonlyArray<SecurityIncidentKind>,
): ReadonlyArray<SecurityIncidentRecovery> {
  const needed = new Set(
    incidents.map((incident) => getSecurityIncidentGuidance(incident).recovery),
  );
  return RECOVERY_ORDER.filter((recovery) => needed.has(recovery));
}

/** Whether the way out of these incidents is to export and restore the identity. */
export function securityIncidentsStartOver(
  recovery: SecurityIncidentRecovery,
  incidents: ReadonlyArray<SecurityIncidentKind>,
): boolean {
  if (recovery === "restore") return true;
  return incidents
    .map(getSecurityIncidentGuidance)
    .some((guidance) => guidance.recovery === recovery && guidance.startsOver);
}

/**
 * The incident to lead with: the first, in the given (newest first) order, of
 * those calling for the most urgent recovery. Null when there are none.
 */
export function getMostUrgentSecurityIncident<T extends SecurityIncidentKind>(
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
