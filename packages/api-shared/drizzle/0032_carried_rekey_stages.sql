CREATE TABLE "carried_rekey_stage_entries" (
	"stage_id" uuid NOT NULL,
	"container_id" uuid NOT NULL,
	"seq_index" integer NOT NULL,
	"expected_previous_manifest_hash" text NOT NULL,
	"expected_manifest_hash" text NOT NULL,
	"expected_key_epoch_id" text NOT NULL,
	"expected_parent_container_id" uuid NOT NULL,
	"expected_parent_manifest_hash" text NOT NULL,
	"expected_parent_key_epoch_id" text NOT NULL,
	"referenced_policy_refs" jsonb NOT NULL,
	"referenced_device_heads" jsonb NOT NULL,
	"mutation_request" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "carried_rekey_stage_entries_pk" PRIMARY KEY("stage_id","container_id"),
	CONSTRAINT "carried_rekey_stage_entries_seq_index_range" CHECK ("carried_rekey_stage_entries"."seq_index" >= 0 AND "carried_rekey_stage_entries"."seq_index" < 1024),
	CONSTRAINT "carried_rekey_stage_entries_policy_refs_check" CHECK (jsonb_typeof("carried_rekey_stage_entries"."referenced_policy_refs") = 'array'),
	CONSTRAINT "carried_rekey_stage_entries_device_heads_check" CHECK (jsonb_typeof("carried_rekey_stage_entries"."referenced_device_heads") = 'array'),
	CONSTRAINT "carried_rekey_stage_entries_request_check" CHECK (jsonb_typeof("carried_rekey_stage_entries"."mutation_request") = 'object')
);
--> statement-breakpoint
CREATE TABLE "carried_rekey_stages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_container_id" uuid,
	"target_principal_id" uuid,
	"expected_container_ids" jsonb NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "carried_rekey_stages_target_kind_check" CHECK (("carried_rekey_stages"."target_kind" = 'container_rotation' AND "carried_rekey_stages"."target_container_id" IS NOT NULL AND "carried_rekey_stages"."target_principal_id" IS NULL) OR ("carried_rekey_stages"."target_kind" = 'principal_policy' AND "carried_rekey_stages"."target_principal_id" IS NOT NULL AND "carried_rekey_stages"."target_container_id" IS NULL)),
	CONSTRAINT "carried_rekey_stages_expected_ids_check" CHECK (jsonb_typeof("carried_rekey_stages"."expected_container_ids") = 'array' AND jsonb_array_length("carried_rekey_stages"."expected_container_ids") >= 1 AND jsonb_array_length("carried_rekey_stages"."expected_container_ids") <= 1024)
);
--> statement-breakpoint
ALTER TABLE "carried_rekey_stage_entries" ADD CONSTRAINT "carried_rekey_stage_entries_stage_id_carried_rekey_stages_id_fk" FOREIGN KEY ("stage_id") REFERENCES "public"."carried_rekey_stages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "carried_rekey_stage_entries_stage_seq_idx" ON "carried_rekey_stage_entries" USING btree ("stage_id","seq_index");--> statement-breakpoint
CREATE INDEX "carried_rekey_stages_expires_at_idx" ON "carried_rekey_stages" USING btree ("expires_at","id");--> statement-breakpoint
CREATE INDEX "carried_rekey_stages_org_expires_at_idx" ON "carried_rekey_stages" USING btree ("organization_id","expires_at","id");--> statement-breakpoint
CREATE INDEX "carried_rekey_stages_owner_expires_at_idx" ON "carried_rekey_stages" USING btree ("owner_user_id","expires_at","id");