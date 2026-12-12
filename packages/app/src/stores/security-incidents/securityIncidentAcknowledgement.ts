import type { SecurityIncident } from "@tearleads/client-sdk";
import {
  clearStoredPreference,
  loadStoredPreference,
  saveStoredPreference,
} from "../../utils/storedPreference";

const ACKNOWLEDGEMENT_KEY_PREFIX =
  "tearleads.security-incidents.acknowledged:v1";

type AcknowledgedIncident = Pick<
  SecurityIncident,
  "detectedAt" | "id" | "occurrenceCount"
>;

/** How far the user had seen one incident when they dismissed it. */
interface DismissedIncident {
  readonly count: number;
  /** The ledger row's first detection, which a rebuilt row does not share. */
  readonly detectedAt: string;
}

/**
 * What an identity's last dismissal covered: each incident's occurrence count
 * and first detection then, by id. It does not compare detection times, which
 * come from the device clock and from writes that may land late.
 */
export type SecurityIncidentAcknowledgement = ReadonlyMap<
  string,
  DismissedIncident
>;

const NONE: SecurityIncidentAcknowledgement = new Map();

function getAcknowledgementKey(scopeId: string): string {
  return `${ACKNOWLEDGEMENT_KEY_PREFIX}:${scopeId}`;
}

function parseDismissedIncident(value: unknown): DismissedIncident | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [count, detectedAt] = value;
  return Number.isSafeInteger(count) &&
    count > 0 &&
    typeof detectedAt === "string"
    ? { count, detectedAt }
    : null;
}

function parseAcknowledgement(
  stored: string | null,
): SecurityIncidentAcknowledgement {
  if (stored === null) return NONE;
  const parsed: unknown = JSON.parse(stored);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return NONE;
  }
  const seen = new Map<string, DismissedIncident>();
  for (const [id, value] of Object.entries(parsed)) {
    const dismissed = parseDismissedIncident(value);
    if (dismissed) seen.set(id, dismissed);
  }
  return seen;
}

/** The identity's last dismissal, or none. */
export function loadSecurityIncidentAcknowledgement(
  scopeId: string,
): SecurityIncidentAcknowledgement {
  return loadStoredPreference(
    getAcknowledgementKey(scopeId),
    parseAcknowledgement,
  );
}

/** Records the incidents as seen, as far as the ledger now has them. */
export function saveSecurityIncidentAcknowledgement(
  scopeId: string,
  incidents: ReadonlyArray<AcknowledgedIncident>,
): SecurityIncidentAcknowledgement {
  const seen = new Map(
    incidents.map((incident) => [
      incident.id,
      { count: incident.occurrenceCount, detectedAt: incident.detectedAt },
    ]),
  );
  const stored = Object.fromEntries(
    [...seen].map(([id, { count, detectedAt }]) => [id, [count, detectedAt]]),
  );
  saveStoredPreference(getAcknowledgementKey(scopeId), JSON.stringify(stored));
  return seen;
}

/** Forgets the identity's dismissal along with the rest of its local data. */
export function clearSecurityIncidentAcknowledgement(scopeId: string): void {
  clearStoredPreference(getAcknowledgementKey(scopeId));
}

/**
 * The incidents the dismissal did not cover, in ledger order: new ones, ones
 * that occurred again since, whenever their writes landed, and ones the ledger
 * recorded afresh after losing their row, which restart their count.
 */
export function listUnacknowledgedSecurityIncidents<
  T extends AcknowledgedIncident,
>(incidents: ReadonlyArray<T>, seen: SecurityIncidentAcknowledgement): T[] {
  return incidents.filter((incident) => {
    const dismissed = seen.get(incident.id);
    return (
      dismissed === undefined ||
      dismissed.detectedAt !== incident.detectedAt ||
      dismissed.count < incident.occurrenceCount
    );
  });
}
