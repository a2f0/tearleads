-- Retire server-side document rotation baselines and staged baseline uploads
-- (#3588 Option C1). Backfill any committed update row whose ciphertext still
-- lives by reference in document_baseline_segments before restoring
-- encrypted_data NOT NULL and dropping the baseline columns, indexes,
-- constraint, and staging tables.
UPDATE "document_updates" u SET "encrypted_data" = s."encrypted_data" FROM "document_baseline_segments" s WHERE u."encrypted_data" IS NULL AND s."update_id" = u."id";--> statement-breakpoint
ALTER TABLE "document_updates" DROP CONSTRAINT "document_updates_payload_by_reference";--> statement-breakpoint
DROP INDEX "document_updates_baseline_segment_idx";--> statement-breakpoint
DROP INDEX "document_updates_baseline_idx";--> statement-breakpoint
ALTER TABLE "document_updates" ALTER COLUMN "encrypted_data" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "document_updates" DROP COLUMN "baseline_id";--> statement-breakpoint
ALTER TABLE "document_updates" DROP COLUMN "baseline_segment_index";--> statement-breakpoint
ALTER TABLE "document_updates" DROP COLUMN "baseline_segment_count";--> statement-breakpoint
ALTER TABLE "document_updates" DROP COLUMN "baseline_segments_digest";--> statement-breakpoint
ALTER TABLE "document_updates" DROP COLUMN "baseline_covers_through_update_id";--> statement-breakpoint
DROP TABLE "document_baseline_segment_spans" CASCADE;--> statement-breakpoint
DROP TABLE "document_baseline_segments" CASCADE;--> statement-breakpoint
DROP TABLE "document_baseline_stages" CASCADE;
