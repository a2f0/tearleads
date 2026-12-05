import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Organizations whose content sync this user has paused on this device.
 *
 * The device's own record of the user's choice, which the server also keeps on
 * their roster entry and sends with their membership list, so a device that
 * starts offline still honors it. It is never an access or keying input: a
 * paused organization keeps its grants, keys, and local copy; the device only
 * stops sending and fetching its content until the user resumes.
 */
export const organizationSyncPauses = sqliteTable("organization_sync_pauses", {
  /** Organization whose content sync is paused; resuming deletes the row. */
  organizationId: text("organization_id").primaryKey(),
});

/**
 * Organizations resumed from a local sync pause that still owe one completed
 * full-tree remote container crawl so watermarks advanced while paused cannot
 * hide containers created or moved during the pause. Keyed by a per-resume
 * nonce so a crawl that started before a newer pause/resume cycle cannot clear
 * the newer cycle's owed reset.
 */
export const organizationSyncResumeResets = sqliteTable(
  "organization_sync_resume_resets",
  {
    /** Resumed organization that still owes the full-tree crawl. */
    organizationId: text("organization_id").primaryKey(),
    /**
     * Random UUID minted when sync resumed. A finished crawl deletes the
     * row only while this still matches the nonce it started under.
     */
    resumeNonce: text("resume_nonce").notNull(),
  },
);

export const organizationSyncPauseTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(organizationSyncPauses),
  defineSqlTableSchema(organizationSyncResumeResets),
];

export const organizationSyncPauseSQLiteSchema = {
  organizationSyncPauses,
  organizationSyncResumeResets,
};
