import type { SecurityIncidentsState } from "../../../stores/security-incidents/securityIncidentsState";
import { formatOpaqueIdentifier, formatTable } from "../report/reportTables";

/**
 * The Security tab as the support report copies it. An incident holds only
 * codes, operation names, object kinds, identifiers, and timestamps; its
 * evidence hashes stay out of the report, and an identifier that is not a
 * UUID is redacted like every other opaque value the report copies.
 */
export function formatSecurityIncidentSection(
  state: SecurityIncidentsState,
): ReadonlyArray<string> {
  const heading = "## Security Incidents";
  switch (state.status) {
    case "loading":
      return [heading, "", "_The incident ledger was still loading._"];
    case "unavailable":
      return [
        heading,
        "",
        "_The local database is not ready, so security incidents are unavailable._",
      ];
    case "ready":
      if (state.incidents.length === 0) {
        return [heading, "", "_No security incidents recorded._"];
      }
      return [
        heading,
        "",
        formatTable(
          [
            "Code",
            "Operation",
            "Object Kind",
            "Object",
            "Organization",
            "First Seen",
            "Last Seen",
            "Count",
          ],
          state.incidents.map((incident) => [
            incident.code,
            incident.operation,
            incident.objectKind,
            formatOpaqueIdentifier(incident.objectId),
            formatOpaqueIdentifier(incident.organizationId),
            incident.detectedAt,
            incident.lastDetectedAt,
            String(incident.occurrenceCount),
          ]),
        ),
      ];
  }
}
