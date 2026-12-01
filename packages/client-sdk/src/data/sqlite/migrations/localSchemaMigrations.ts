import type { ExecSql } from "../sqlExec";
import { migrateCalendarItemsRowId } from "./migrateCalendarItemRowId";

export interface LocalSchemaMigrationContext {
  /**
   * Whether a table exists. Features create their tables lazily, so a
   * migration must skip a table this database never created: the table's
   * ensure creates it later in the current shape.
   */
  hasTable(name: string): Promise<boolean>;
}

export interface LocalSchemaStep {
  readonly version: number;
  readonly name: string;
}

export interface LocalSchemaMigration extends LocalSchemaStep {
  /**
   * Upgrades the local database from `version - 1` to `version`. It runs on
   * the locked executor inside the migration savepoint, so it must not BEGIN,
   * COMMIT, or change `PRAGMA foreign_keys`. Write it against the shape at
   * `version - 1`, never by importing current table definitions.
   */
  up(execSql: ExecSql, context: LocalSchemaMigrationContext): Promise<void>;
}

/**
 * Version 1 is the shape the SDK's table definitions created when local
 * migrations began. It has no steps: a database from before the ledger is
 * recorded at this version, and an older shape still fails its tables'
 * required-column check.
 */
export const LOCAL_SCHEMA_BASELINE: LocalSchemaStep = {
  name: "baseline",
  version: 1,
};

const DIRECTORY_USERS_TABLE = "organization_read_model_directory_users";

/**
 * Ordered and append-only: version 2 first, each one after the last. Never
 * edit or remove a shipped step; a correction is a new step.
 */
export const localSchemaMigrations: ReadonlyArray<LocalSchemaMigration> = [
  {
    // Directory rows carry key fingerprints only; public keys come from the
    // trusted identity store. Neither column is indexed or constrained.
    name: "drop_directory_user_public_keys",
    up: async (execSql, context) => {
      if (!(await context.hasTable(DIRECTORY_USERS_TABLE))) return;
      for (const column of ["signing_public_key", "encapsulation_public_key"]) {
        await execSql(
          `ALTER TABLE "${DIRECTORY_USERS_TABLE}" DROP COLUMN "${column}"`,
        );
      }
    },
    version: 2,
  },
  {
    // No reader ever used a recorded failure's HTTP status; the message and
    // attempt time explain a blocked document. The column is unindexed. A
    // documents table without it (never created, or not this SDK's table in a
    // restored backup) has nothing to drop.
    name: "drop_document_sync_failure_status",
    up: async (execSql) => {
      const column = await execSql(
        "SELECT name FROM pragma_table_info('documents') WHERE name = 'sync_failure_status'",
      );
      if (column.length === 0) return;
      await execSql(
        'ALTER TABLE "documents" DROP COLUMN "sync_failure_status"',
      );
    },
    version: 3,
  },
  {
    name: "replay_commit_ordered_discovery",
    up: async (execSql, context) => {
      if (!(await context.hasTable("container_sync_watermarks"))) return;
      // Older SDKs could checkpoint a publication before reconciling an
      // unlink or a restored subtree. Legacy UUID cursors already replay.
      await execSql(
        "ALTER TABLE container_sync_watermarks ADD COLUMN cursor_format INTEGER NOT NULL DEFAULT 1",
      );
    },
    version: 4,
  },
  {
    name: "project_document_attachment_names",
    up: async (execSql, context) => {
      if (await context.hasTable("document_projection_text")) {
        await execSql(
          "ALTER TABLE document_projection_text ADD COLUMN attachment_names TEXT",
        );
      }
    },
    version: 5,
  },
  {
    name: "mark_requeued_pending_attachments",
    up: async (execSql, context) => {
      if (await context.hasTable("document_pending_attachments")) {
        await execSql(
          "ALTER TABLE document_pending_attachments ADD COLUMN requeued INTEGER NOT NULL DEFAULT 0",
        );
      }
    },
    version: 6,
  },
  {
    // Every verdict is reached under the content key its update's signed
    // envelope commits to, so neither a void row nor a Loro read window
    // names the key it was read with. None of these columns is indexed or
    // part of a key. No step creates either table: each one's ensure does,
    // after migrating. A database at version 6 from before a table (step 6
    // shipped a day before the void table, two before the window table), a
    // pre-ledger database, or a backup any of them took lacks it, and
    // failing here would leave that database unopenable.
    name: "drop_document_sync_key_columns",
    up: async (execSql) => {
      for (const table of ["document_void_updates", "document_loro_windows"]) {
        const columns = new Set(
          (await execSql(`SELECT name FROM pragma_table_info('${table}')`)).map(
            ({ name }) => String(name),
          ),
        );
        for (const column of ["content_key_epoch", "key_fingerprint"]) {
          if (!columns.has(column)) continue;
          await execSql(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
        }
      }
    },
    version: 7,
  },
  {
    // A record moved to a fresh writer peer keeps the salt that derives it,
    // so a reload writes on that peer and not the refused one.
    name: "add_document_peer_salt",
    up: async (execSql, context) => {
      if (await context.hasTable("documents")) {
        await execSql('ALTER TABLE "documents" ADD COLUMN "peer_salt" TEXT');
      }
    },
    version: 8,
  },
  {
    // A container listing advertises its metadata document's update count,
    // which a processed cursor covers, instead of a version vector. A cursor
    // recorded before its pull's count is known covers no count. An owed
    // read keeps its debt at a count of 1, which only a completed pull of a
    // document with an update settles. That count is below what the listing
    // saw, so a read from a replica behind that listing could settle it
    // early: while any debt is owed, every container lane lists again from
    // the start, owing each read again at the count the server now reports.
    name: "count_metadata_listing_updates",
    up: async (execSql, context) => {
      if (await context.hasTable("document_sync_progress")) {
        await execSql(
          "ALTER TABLE document_sync_progress ADD COLUMN through_update_count INTEGER",
        );
      }
      if (!(await context.hasTable("container_metadata_revalidations"))) {
        return;
      }
      await execSql(
        "ALTER TABLE container_metadata_revalidations ADD COLUMN advertised_update_count INTEGER NOT NULL DEFAULT 1",
      );
      await execSql(
        "ALTER TABLE container_metadata_revalidations DROP COLUMN advertised_version_vector",
      );
      if (await context.hasTable("container_sync_watermarks")) {
        await execSql(
          `UPDATE container_sync_watermarks
           SET watermark_updated_at = NULL, watermark_id = NULL
           WHERE lane_kind = 'container_parent'
             AND EXISTS (SELECT 1 FROM container_metadata_revalidations)`,
        );
      }
    },
    version: 9,
  },
  {
    // A read window names what its death is charged to: an update, or a key
    // rotation's rebuild of accepted history (#3194). A window open across
    // the upgrade was a read window. No step creates the table: its ensure
    // does, after migrating.
    name: "add_loro_window_kind",
    up: async (execSql, context) => {
      if (await context.hasTable("document_loro_windows")) {
        await execSql(
          `ALTER TABLE "document_loro_windows" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'read'`,
        );
      }
    },
    version: 10,
  },
  {
    // A document lane's watermark now promises that every row it passed was
    // checked against this device's processed cursor, with a read owed where
    // the cursor fell short (#3256). An earlier SDK advanced a lane without
    // that check and probed every opened document instead. Forget the
    // document-lane cursors, so each lane lists from its start once and
    // checks every row. Parent lanes and restoration markers keep theirs.
    name: "relist_document_lanes_for_owed_reads",
    up: async (execSql, context) => {
      if (!(await context.hasTable("container_sync_watermarks"))) return;
      await execSql(
        `UPDATE container_sync_watermarks
            SET watermark_id = NULL, watermark_updated_at = NULL
          WHERE lane_kind = 'container_documents'`,
      );
    },
    version: 11,
  },
  {
    // An administrator may require a member to sign in with two-factor
    // authentication. Every member existing before this step had no such
    // requirement, which the default records; a later change rewrites the
    // row through the directory lane. The column is unindexed.
    name: "add_directory_two_factor_required",
    up: async (execSql, context) => {
      if (!(await context.hasTable(DIRECTORY_USERS_TABLE))) return;
      await execSql(
        `ALTER TABLE "${DIRECTORY_USERS_TABLE}" ADD COLUMN "two_factor_required" INTEGER NOT NULL DEFAULT 0`,
      );
    },
    version: 12,
  },
  {
    // A device judges a peer refusal against what it has seen the server
    // commit, which the record now keeps (#3263). No record written before
    // this step has one, so the column starts null: nothing is known
    // committed until the next sync settlement. It is unindexed.
    name: "add_document_committed_version",
    up: async (execSql, context) => {
      if (await context.hasTable("documents")) {
        await execSql(
          'ALTER TABLE "documents" ADD COLUMN "committed_version" TEXT',
        );
      }
    },
    version: 13,
  },
  {
    // The catch-up after an acknowledged connection now lists only the
    // document lanes that are owed a listing: those a tree listing showed
    // moved, and those never settled (#3256). An earlier SDK listed every
    // lane instead, and its tree listings advanced without owing anything.
    // If it stopped between a tree listing and that sweep, no record says
    // which lanes the sweep still owed. Mark every document lane unsettled,
    // so each is listed once more from its cursor. No step creates
    // `document_lane_revalidations`: its ensure does, after migrating.
    name: "relist_document_lanes_once_for_owed_lanes",
    up: async (execSql, context) => {
      if (!(await context.hasTable("container_sync_watermarks"))) return;
      await execSql(
        `UPDATE container_sync_watermarks
            SET checked_at = NULL
          WHERE lane_kind = 'container_documents'`,
      );
    },
    version: 14,
  },
  {
    // A rotation baseline is an ordered group of updates built for the
    // request that rotates and never queued (#3238), so no queued row is a
    // baseline and nothing reads the vector that marked one. The column is
    // unindexed and unconstrained. A table without it (never created, or one
    // from before the unified update log, which the schema check refuses
    // next) has nothing to drop. No shipped writer ever set the vector. A
    // row that has one is a queued snapshot baseline: with the column gone
    // it would read as an ordinary queued update whose payload is a
    // snapshot, which no reader takes. This step cannot rewrite it, so a
    // database that holds one is refused and needs a reset.
    name: "drop_queued_baseline_source_version",
    up: async (execSql) => {
      const column = await execSql(
        "SELECT name FROM pragma_table_info('document_history_updates') WHERE name = 'source_version_vector'",
      );
      if (column.length === 0) return;
      const queuedBaseline = await execSql(
        'SELECT 1 FROM "document_history_updates" WHERE "source_version_vector" IS NOT NULL LIMIT 1',
      );
      if (queuedBaseline.length > 0) {
        throw new Error(
          "Local database holds a queued rotation baseline, which is obsolete; reset the local database before continuing",
        );
      }
      await execSql(
        'ALTER TABLE "document_history_updates" DROP COLUMN "source_version_vector"',
      );
    },
    version: 15,
  },
  {
    // A listing's debt now belongs to the record it found behind, not to the
    // document (#3339). Two records can name one server document after an
    // identity recovery or a relink, and a pull settled the document's debt
    // against one record's cursor while the other stayed behind. The debt
    // also keeps the listed access head's epoch, so a pull a replica
    // answered from before the head moved settles nothing. Each debt passes
    // to every record of its document; the head an old row never kept is
    // epoch 0, which any key bundle covers, as it did before. A debt of a
    // document no record holds is dropped, as the catch-up would. No step
    // creates the table: its ensure does, after migrating.
    name: "owe_listing_reads_per_record",
    up: async (execSql, context) => {
      if (!(await context.hasTable("document_listing_revalidations"))) return;
      await execSql(`CREATE TABLE "document_listing_revalidations_by_record" (
        "local_id" TEXT NOT NULL PRIMARY KEY,
        "document_id" TEXT NOT NULL,
        "advertised_update_count" INTEGER NOT NULL,
        "advertised_access_epoch" INTEGER NOT NULL,
        "revision" TEXT NOT NULL,
        "requested_at" TEXT NOT NULL
      )`);
      if (await context.hasTable("documents")) {
        await execSql(
          `INSERT INTO "document_listing_revalidations_by_record"
             (local_id, document_id, advertised_update_count,
              advertised_access_epoch, revision, requested_at)
           SELECT record.local_id, debt.document_id,
                  debt.advertised_update_count, 0, debt.revision,
                  debt.requested_at
             FROM "document_listing_revalidations" AS debt
             JOIN "documents" AS record
               ON record.app_kind = 'documents'
              AND record.document_id = debt.document_id`,
        );
      }
      await execSql('DROP TABLE "document_listing_revalidations"');
      await execSql(
        'ALTER TABLE "document_listing_revalidations_by_record" RENAME TO "document_listing_revalidations"',
      );
    },
    version: 16,
  },
  {
    // Container create holds (awaiting a parent listing after a root fold,
    // taken system slot, or too-deep path) moved from sentinel strings in
    // `last_error` into typed `hold_kind` / `hold_since` columns (#3374), so
    // `last_error` holds only real replay failures. Backfill any pending
    // container create row carrying the v16 sentinel messages and clear its
    // `last_error`.
    name: "type_container_create_intent_holds",
    up: async (execSql, context) => {
      if (!(await context.hasTable("local_intents"))) return;
      const columns = new Set(
        (await execSql("SELECT name FROM pragma_table_info('local_intents')"))
          .map(({ name }) => name)
          .filter((name): name is string => typeof name === "string"),
      );
      if (!columns.has("hold_kind")) {
        await execSql(
          'ALTER TABLE "local_intents" ADD COLUMN "hold_kind" TEXT',
        );
      }
      if (!columns.has("hold_since")) {
        await execSql(
          'ALTER TABLE "local_intents" ADD COLUMN "hold_since" TEXT',
        );
      }
      await execSql(
        `UPDATE "local_intents"
            SET "hold_kind" = 'awaiting_parent_listing',
                "hold_since" = "updated_at",
                "last_error" = NULL
          WHERE "lane" = 'container.create'
            AND "sync_status" = 'pending'
            AND "last_error" = 'Container create waits for a listing of its parent'`,
      );
      await execSql(
        `UPDATE "local_intents"
            SET "hold_kind" = 'slot_taken',
                "hold_since" = NULL,
                "last_error" = NULL
          WHERE "lane" = 'container.create'
            AND "sync_status" = 'pending'
            AND "last_error" = 'Container system slot is already taken'`,
      );
      await execSql(
        `UPDATE "local_intents"
            SET "hold_kind" = 'path_too_deep',
                "hold_since" = NULL,
                "last_error" = NULL
          WHERE "lane" = 'container.create'
            AND "sync_status" = 'pending'
            AND "last_error" = 'Container path exceeds maximum depth'`,
      );
    },
    version: 17,
  },
  {
    // Persist root-lane membership so realtime interest declarations send only
    // subtree roots (top-level roots plus directly granted nested folders)
    // without extra HTTP requests (#3353).
    name: "add_container_root_lane_member",
    up: async (execSql, context) => {
      if (!(await context.hasTable("containers"))) return;
      const columns = new Set(
        (await execSql("SELECT name FROM pragma_table_info('containers')"))
          .map(({ name }) => name)
          .filter((name): name is string => typeof name === "string"),
      );
      if (!columns.has("root_lane_member")) {
        await execSql(
          'ALTER TABLE "containers" ADD COLUMN "root_lane_member" INTEGER NOT NULL DEFAULT 0',
        );
      }
      await execSql(
        'UPDATE "containers" SET "root_lane_member" = 1 WHERE "parent_id" IS NULL',
      );
    },
    version: 18,
  },
  {
    // Project each document's optional custom icon slug from its Loro metadata
    // map so listings, search results, and info panels can render it without
    // opening every document snapshot. Nullable and unindexed.
    name: "add_document_projection_icon",
    up: async (execSql, context) => {
      if (!(await context.hasTable("document_projection"))) return;
      const columns = new Set(
        (
          await execSql(
            "SELECT name FROM pragma_table_info('document_projection')",
          )
        )
          .map(({ name }) => name)
          .filter((name): name is string => typeof name === "string"),
      );
      if (!columns.has("icon")) {
        await execSql(
          'ALTER TABLE "document_projection" ADD COLUMN "icon" TEXT',
        );
      }
    },
    version: 19,
  },
  {
    // Anchor `document_calendar_items` with an explicit INTEGER PRIMARY KEY
    // (`calendar_item_rowid`) so external-content FTS5 tables survive VACUUM.
    name: "add_calendar_item_rowid",
    up: migrateCalendarItemsRowId,
    version: 20,
  },
  {
    // Drop legacy `document_projection_container_idx` and retired app projections.
    name: "drop_legacy_document_projection_container_index",
    up: async (execSql, context) => {
      if (await context.hasTable("document_projection")) {
        await execSql(
          'DROP INDEX IF EXISTS "document_projection_container_idx"',
        );
      }
      for (const k of [
        "birth_certificate",
        "credit_card",
        "driver_license",
        "passport",
      ]) {
        await execSql(`DROP TABLE IF EXISTS "${k}_projection"`);
      }
    },
    version: 21,
  },
];

const STEP_NAME_PATTERN = /^[a-z0-9_]+$/;

/** Rejects a registry whose versions are not consecutive from 2. */
export function assertLocalSchemaMigrations(
  migrations: ReadonlyArray<LocalSchemaMigration>,
): void {
  for (const [index, migration] of migrations.entries()) {
    const expected = LOCAL_SCHEMA_BASELINE.version + index + 1;
    if (migration.version !== expected) {
      throw new Error(
        `Local schema migration ${migration.name} has version ${migration.version}; expected ${expected}`,
      );
    }
    if (!STEP_NAME_PATTERN.test(migration.name)) {
      throw new Error(
        `Local schema migration ${migration.version} needs a snake_case name`,
      );
    }
  }
}

/** The steps a database at the newest version has recorded, in order. */
export function localSchemaSteps(
  migrations: ReadonlyArray<LocalSchemaMigration>,
): ReadonlyArray<LocalSchemaStep> {
  return [
    LOCAL_SCHEMA_BASELINE,
    ...migrations.map(({ name, version }) => ({ name, version })),
  ];
}
