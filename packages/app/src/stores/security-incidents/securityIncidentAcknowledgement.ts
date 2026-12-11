import type { SecurityIncident } from "@tearleads/client-sdk";
import {
  clearStoredPreference,
  loadStoredPreference,
  saveStoredPreference,
} from "../../utils/storedPreference";

const ACKNOWLEDGEMENT_KEY_PREFIX =
  "tearleads.security-incidents.acknowledged:v1";

/**
 * What an identity's last dismissal covered: each incident's id and the
 * occurrence count it had then. It does not rely on detection times, which
 * come from the device clock and from writes that may land late.
 */
export type SecurityIncidentAcknowledgement = ReadonlyMap<string, number>;

const NONE: SecurityIncidentAcknowledgement = new Map();

function getAcknowledgementKey(scopeId: string): string {
  return `${ACKNOWLEDGEMENT_KEY_PREFIX}:${scopeId}`;
}

function parseAcknowledgement(
  stored: string | null,
): SecurityIncidentAcknowledgement {
  if (stored === null) return NONE;
  const parsed: unknown = JSON.parse(stored);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return NONE;
  }
  const seen = new Map<string, number>();
  for (const [id, count] of Object.entries(parsed)) {
    if (Number.isSafeInteger(count) && count > 0) seen.set(id, count);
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

/** Records the incidents as seen, at their current occurrence counts. */
export function saveSecurityIncidentAcknowledgement(
  scopeId: string,
  incidents: ReadonlyArray<Pick<SecurityIncident, "id" | "occurrenceCount">>,
): SecurityIncidentAcknowledgement {
  const seen = new Map(
    incidents.map((incident) => [incident.id, incident.occurrenceCount]),
  );
  saveStoredPreference(
    getAcknowledgementKey(scopeId),
    JSON.stringify(Object.fromEntries(seen)),
  );
  return seen;
}

/** Forgets the identity's dismissal along with the rest of its local data. */
export function clearSecurityIncidentAcknowledgement(scopeId: string): void {
  clearStoredPreference(getAcknowledgementKey(scopeId));
}

/**
 * The incidents the dismissal did not cover, in ledger order: new ones, and
 * ones that occurred again since, whenever their writes landed.
 */
export function listUnacknowledgedSecurityIncidents<
  T extends Pick<SecurityIncident, "id" | "occurrenceCount">,
>(incidents: ReadonlyArray<T>, seen: SecurityIncidentAcknowledgement): T[] {
  return incidents.filter(
    (incident) => (seen.get(incident.id) ?? 0) < incident.occurrenceCount,
  );
}
