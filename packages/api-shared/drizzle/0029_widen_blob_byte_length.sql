ALTER TABLE "blob_audit_objects" ALTER COLUMN "byte_length" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "blob_stages" ALTER COLUMN "byte_length" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "blobs" ALTER COLUMN "byte_length" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "blob_audit_objects" ADD CONSTRAINT "blob_audit_objects_byte_length_range" CHECK ("blob_audit_objects"."byte_length" >= 1 AND "blob_audit_objects"."byte_length" <= 52429025563);--> statement-breakpoint
ALTER TABLE "blob_stages" ADD CONSTRAINT "blob_stages_byte_length_range" CHECK ("blob_stages"."byte_length" >= 1 AND "blob_stages"."byte_length" <= 52429025563);--> statement-breakpoint
ALTER TABLE "blobs" ADD CONSTRAINT "blobs_byte_length_range" CHECK ("blobs"."byte_length" >= 1 AND "blobs"."byte_length" <= 52429025563);