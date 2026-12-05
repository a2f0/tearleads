-- Each document content-key epoch stores its write-once writer-signed bundle,
-- bundle hash, and (for epochs >= 2) predecessor DEK bridge and sealed DEK
-- keyring (#3588 Option C1). Pre-cutover document epochs carry none, so
-- pre-cutover document data is reset under the greenfield ruling: with no
-- default on signed_bundle/bundle_hash, this fails and rolls back on a
-- database that still holds pre-cutover epoch rows.
ALTER TABLE "document_content_key_epochs" ADD COLUMN "predecessor_bridge" jsonb;--> statement-breakpoint
ALTER TABLE "document_content_key_epochs" ADD COLUMN "sealed_keyring" jsonb;--> statement-breakpoint
ALTER TABLE "document_content_key_epochs" ADD COLUMN "signed_bundle" jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "document_content_key_epochs" ADD COLUMN "bundle_hash" text NOT NULL;