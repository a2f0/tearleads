import { sql } from "drizzle-orm";
import { boolean, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { checks } from "./checkRules";
import { organizations } from "./organizations";

/**
 * The platform's one operator organization. Root access is membership of its
 * reserved Admins group at the current signed state: an identity holds root
 * exactly while it is one of the organization's administrators, so granting
 * and revoking root are signed Admins policy commits by those administrators,
 * and every operator can read the roster profiles the root console labels
 * operators with.
 *
 * The table holds at most one row: its primary key is a boolean that must be
 * true. With no row, no identity holds root. The API CLI's
 * `designate-operator-org` writes it; nothing else does.
 *
 * Columns:
 * - `singleton`: Always true; the primary key that admits one row.
 * - `organizationId`: The designated organization. The foreign key refuses
 *   deleting the organization while it is designated.
 * - `designatedAt`: When the API CLI designated it.
 */
export const operatorOrganization = pgTable(
  "operator_organization",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    designatedAt: timestamp("designated_at").defaultNow().notNull(),
  },
  (table) => [
    ...checks({
      operator_organization_singleton: sql`${table.singleton}`,
    }),
  ],
);
