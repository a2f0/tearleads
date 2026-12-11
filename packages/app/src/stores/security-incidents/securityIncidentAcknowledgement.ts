import type { SecurityIncident } from "@tearleads/client-sdk";
import {
  clearStoredPreference,
  loadStoredPreference,
  saveStoredPreference,
} from "../../utils/storedPreference";

const ACKNOWLEDGEMENT_KEY_PREFIX =
  "tearleads.security-incidents.acknowledged:v1";

/** Storage key for when one identity last dismissed its incident alert. */
function getAcknowledgementKey(scopeId: string): string {
  return `${ACKNOWLEDGEMENT_KEY_PREFIX}:${scopeId}`;
}

function parseDetectionTime(value: string | null): number | null {
  if (value === null) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** The latest detection time the identity dismissed, or null if none. */
export function loadSecurityIncidentAcknowledgement(
  scopeId: string,
): number | null {
  return loadStoredPreference(getAcknowledgementKey(scopeId), (stored) =>
    parseDetectionTime(stored),
  );
}

export function saveSecurityIncidentAcknowledgement(
  scopeId: string,
  acknowledgedThrough: number,
): void {
  saveStoredPreference(
    getAcknowledgementKey(scopeId),
    new Date(acknowledgedThrough).toISOString(),
  );
}

/** Forgets the identity's dismissal along with the rest of its local data. */
export function clearSecurityIncidentAcknowledgement(scopeId: string): void {
  clearStoredPreference(getAcknowledgementKey(scopeId));
}

/** The latest detection among the incidents, or null when there are none. */
export function getLatestSecurityIncidentDetection(
  incidents: ReadonlyArray<Pick<SecurityIncident, "lastDetectedAt">>,
): number | null {
  let latest: number | null = null;
  for (const incident of incidents) {
    const time = parseDetectionTime(incident.lastDetectedAt);
    if (time !== null && (latest === null || time > latest)) latest = time;
  }
  return latest;
}

/**
 * The incidents detected after the dismissal, in ledger order. A repeat of a
 * dismissed incident counts as a new detection, since it moves that incident's
 * `lastDetectedAt` forward.
 */
export function listUnacknowledgedSecurityIncidents<
  T extends Pick<SecurityIncident, "lastDetectedAt">,
>(incidents: ReadonlyArray<T>, acknowledgedThrough: number | null): T[] {
  return incidents.filter((incident) => {
    if (acknowledgedThrough === null) return true;
    const time = parseDetectionTime(incident.lastDetectedAt);
    return time === null || time > acknowledgedThrough;
  });
}
