-- Root access becomes administration of one designated operator
-- organization (its reserved Admins group), replacing the `users.is_root` flag. `operator_organization`
-- holds at most one row (its boolean primary key must be true); with no row,
-- no identity holds root until the API CLI's `designate-operator-org` runs.
--
-- This drops `is_root` in the same release on purpose (greenfield): a Worker
-- still running the previous build fails sign-ins and root checks between this
-- migration and the new Worker's publish. Existing root identities lose root
-- until an operator organization is designated.
CREATE TABLE "operator_organization" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"organization_id" uuid NOT NULL,
	"designated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "operator_organization_singleton" CHECK ("operator_organization"."singleton")
);
--> statement-breakpoint
DROP INDEX "users_root_created_at_id_idx";--> statement-breakpoint
ALTER TABLE "operator_organization" ADD CONSTRAINT "operator_organization_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "is_root";