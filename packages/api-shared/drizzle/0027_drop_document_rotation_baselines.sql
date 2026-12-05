-- Retire server-side document rotation baselines and staged baseline uploads
-- (#3588 Option C1). Content-key rotations now persist write-once
-- predecessor_bridge and sealed_keyring artifacts on
-- document_content_key_epochs instead of rotation baseline segment groups.
--
-- This is a signed-shape flag day (see "Signed-shape invariants" in
-- docs/developer/api/api-persistence.md) and breaks expand-then-contract on
-- purpose: committed baseline segments signed baselineId,
-- baselineSegmentIndex, baselineSegmentCount, baselineSegmentsDigest, and
-- coversThroughUpdateId in documentContentRecordMetadata, which this build no
-- longer hashes or serves, and previous API Workers select those columns and
-- serve the baseline-stage routes. The check constraint below fails on a
-- database that still holds any committed baseline row, and the migrator's
-- transaction rolls back; dropping baseline_id then drops the constraint with
-- it. Deploy this only through the greenfield reset, which stops old writers
-- with the API maintenance Worker before dropping data, applies this to empty
-- tables, and only then publishes the API Worker.
ALTER TABLE "document_updates" ADD CONSTRAINT "document_updates_no_rotation_baseline" CHECK ("baseline_id" IS NULL);--> statement-breakpoint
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
