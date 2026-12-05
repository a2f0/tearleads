import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema } from "../sqlTableSchema";

/**
 * Durable local evidence that an SDK trust-boundary verification failed.
 *
 * Error messages and decrypted values are deliberately excluded. Callers may
 * attach only hashes that were already part of the verified protocol object.
 * Repeated detections of the same evidence update only the occurrence count
 * and last-detected timestamp. Remote-state resets do not include this table,
 * so an API rollback cannot erase the client's record of having detected it.
 */
export const securityIncidents = sqliteTable(
  "security_incidents",
  {
    /**
     * `incident_v1_` and the hex SHA-256 of the incident's identity: every
     * column from `trustDomain` through `evidenceHashes`. A repeat detection
     * therefore lands on the same row.
     */
    id: text("id").primaryKey(),
    /**
     * Identity trust domain of the SDK instance that recorded the incident:
     * the API's canonical URL (origin and path, no trailing slash), or null
     * when none resolved. Incidents are listed and retained per trust domain.
     */
    trustDomain: text("trust_domain"),
    /**
     * The keying verification code that failed, or
     * `unrecognized_verification_code` when the error carried no known code.
     */
    code: text("code").notNull(),
    /**
     * Name of the SDK operation that detected the failure, such as
     * `session.login`, at most 128 characters.
     */
    operation: text("operation").notNull(),
    /**
     * Kind of object being verified: `blob`, `container`, `document`,
     * `principal`, `user`, or `unknown`.
     */
    objectKind: text("object_kind").notNull(),
    /** Id of that object, at most 256 characters, or null when none applies. */
    objectId: text("object_id"),
    /** Organization of the object, at most 256 characters, or null. */
    organizationId: text("organization_id"),
    /**
     * Canonical JSON object (keys in code-unit order) mapping a label to a
     * hash taken from the verified protocol object, such as `stateHash`; at
     * most 32 entries, and `{}` when there are none.
     */
    evidenceHashes: text("evidence_hashes").notNull(),
    /** ISO-8601 time of the first equivalent detection. */
    detectedAt: text("detected_at").notNull(),
    /**
     * ISO-8601 time of the most recent equivalent detection. Past 1,000 rows
     * in a trust domain, the row detected least recently is deleted.
     */
    lastDetectedAt: text("last_detected_at").notNull(),
    /** Number of equivalent detections the row records, starting at 1. */
    occurrenceCount: integer("occurrence_count").notNull().default(1),
  },
  (table) => [
    index("security_incidents_trust_last_detected_idx").on(
      table.trustDomain,
      table.lastDetectedAt,
    ),
  ],
);

export const securityIncidentTable = defineSqlTableSchema(securityIncidents);
