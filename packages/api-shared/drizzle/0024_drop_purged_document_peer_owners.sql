DROP TABLE "purged_document_peer_owners" CASCADE;--> statement-breakpoint
ALTER TABLE "document_peer_owners" DROP COLUMN "restorable_end_counter";--> statement-breakpoint
ALTER TABLE "document_peer_owners" DROP COLUMN "recovery_owner_user_id";--> statement-breakpoint
ALTER TABLE "document_peer_owners" DROP COLUMN "allow_member_restore";