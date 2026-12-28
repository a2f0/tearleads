CREATE TABLE "blob_deletion_document_provenance" (
	"blob_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	CONSTRAINT "blob_deletion_document_provenance_pkey" PRIMARY KEY("blob_id","document_id")
);
--> statement-breakpoint
CREATE INDEX "blob_deletion_document_provenance_org_blob_idx" ON "blob_deletion_document_provenance" USING btree ("organization_id","blob_id");--> statement-breakpoint
CREATE INDEX "blob_deletion_document_provenance_document_idx" ON "blob_deletion_document_provenance" USING btree ("document_id");