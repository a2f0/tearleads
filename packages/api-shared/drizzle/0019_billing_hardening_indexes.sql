DROP INDEX "revenuecat_webhook_events_org_idx";--> statement-breakpoint
DROP INDEX "revenuecat_webhook_events_source_org_idx";--> statement-breakpoint
CREATE INDEX "blob_stages_owner_expires_at_idx" ON "blob_stages" USING btree ("owner_user_id","expires_at");--> statement-breakpoint
CREATE INDEX "organization_billing_provider_customer_idx" ON "organization_billing" USING btree ("provider","provider_customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_billing_seat_assignments_org_user_open_uidx" ON "organization_billing_seat_assignments" USING btree ("organization_id","user_id") WHERE "organization_billing_seat_assignments"."released_at" is null;--> statement-breakpoint
CREATE INDEX "revenuecat_webhook_events_timestamp_id_idx" ON "revenuecat_webhook_events" USING btree ("event_timestamp","id");--> statement-breakpoint
CREATE INDEX "revenuecat_webhook_events_outcome_timestamp_id_idx" ON "revenuecat_webhook_events" USING btree ("outcome","event_timestamp","id");--> statement-breakpoint
CREATE INDEX "revenuecat_webhook_events_org_timestamp_id_idx" ON "revenuecat_webhook_events" USING btree ("organization_id","event_timestamp","id");--> statement-breakpoint
CREATE INDEX "revenuecat_webhook_events_source_org_timestamp_id_idx" ON "revenuecat_webhook_events" USING btree ("source_organization_id","event_timestamp","id");