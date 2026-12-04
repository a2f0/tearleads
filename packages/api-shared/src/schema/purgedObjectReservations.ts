import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./users";

export type PurgedObjectKind = "container" | "document";

/**
 * Container and document ids an organization billing purge freed, each held
 * for the one user who owned that personal organization.
 *
 * Ordinary billing-purge recovery derives fresh HKDF-SHA256 replacement ids
 * per replacement organization, while canonical objects (such as the owner's
 * personal "Me" contact) may be created again under their stable id. The purge
 * records every id it frees in the same transaction that deletes its rows,
 * naming the user whose default organization was purged: the only user
 * `assertReplacementReady` lets replace it. Every create path refuses a
 * reserved id to any other user as anti-squatting defense-in-depth, so nobody
 * who learned an old id from history can take it in another organization. An
 * owner's create under a reserved id deletes the row in its own transaction;
 * from then on the id's head refuses other creates. A shared organization has
 * no owner who can recover it, so its purge reserves nothing.
 *
 * Rows never expire: they guard old purged ids for the lifetime of the owner's
 * user row, are bounded by the owner's own purged folders and documents, and
 * cascade away with the owner's user row.
 */
export const purgedObjectReservations = pgTable(
  "purged_object_reservations",
  {
    objectKind: text("object_kind").$type<PurgedObjectKind>().notNull(),
    objectId: uuid("object_id").notNull(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    purgedOrganizationId: uuid("purged_organization_id").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      name: "purged_object_reservations_pkey",
      columns: [table.objectKind, table.objectId],
    }),
    index("purged_object_reservations_owner_idx").on(table.ownerUserId),
  ],
);
