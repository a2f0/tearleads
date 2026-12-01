DROP INDEX "container_document_sync_tombstones_container_updated_idx";--> statement-breakpoint
DROP INDEX "container_sync_tombstones_user_parent_updated_idx";--> statement-breakpoint
DROP INDEX "container_sync_tombstones_user_root_updated_idx";--> statement-breakpoint
DROP INDEX "containers_parent_updated_idx";--> statement-breakpoint
DROP INDEX "containers_org_depth_updated_idx";--> statement-breakpoint
CREATE INDEX "containers_org_depth_idx" ON "containers" USING btree ("organization_id","depth");