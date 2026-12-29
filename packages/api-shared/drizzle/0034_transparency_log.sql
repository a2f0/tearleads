CREATE TABLE "transparency_log_entries" (
	"log_id" text NOT NULL,
	"leaf_index" bigint NOT NULL,
	"leaf_kind" text NOT NULL,
	"object_key" text NOT NULL,
	"organization_id" uuid,
	"user_id" uuid,
	"leaf_hash" text NOT NULL,
	"prev_hash" text,
	"lineage_hash" text NOT NULL,
	"canonical_leaf_json" text NOT NULL,
	"is_terminal" boolean DEFAULT false NOT NULL,
	"sequenced_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "transparency_log_entries_pkey" PRIMARY KEY("log_id","leaf_index"),
	CONSTRAINT "transparency_log_entries_leaf_index_range" CHECK ("transparency_log_entries"."leaf_index" >= 0 AND "transparency_log_entries"."leaf_index" <= 9007199254740991),
	CONSTRAINT "transparency_log_entries_kind_check" CHECK ("transparency_log_entries"."leaf_kind" IN ('root_identity_pop', 'user_device_state_head', 'principal_policy_head', 'access_manifest_head', 'document_content_key_bundle', 'attachment_binding_event', 'purge_proof', 'document_content_head')),
	CONSTRAINT "transparency_log_entries_object_key_non_empty" CHECK (char_length("transparency_log_entries"."object_key") >= 1),
	CONSTRAINT "transparency_log_entries_leaf_hash_hex" CHECK ("transparency_log_entries"."leaf_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_log_entries_prev_hash_hex" CHECK ("transparency_log_entries"."prev_hash" IS NULL OR "transparency_log_entries"."prev_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_log_entries_lineage_hash_hex" CHECK ("transparency_log_entries"."lineage_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_log_entries_json_non_empty" CHECK (char_length("transparency_log_entries"."canonical_leaf_json") >= 2),
	CONSTRAINT "transparency_log_entries_terminal_check" CHECK ("transparency_log_entries"."is_terminal" = ("transparency_log_entries"."leaf_kind" IN ('root_identity_pop', 'purge_proof'))),
	CONSTRAINT "transparency_log_entries_prev_hash_kind_check" CHECK (("transparency_log_entries"."leaf_kind" <> 'root_identity_pop' OR "transparency_log_entries"."prev_hash" IS NULL) AND ("transparency_log_entries"."leaf_kind" <> 'purge_proof' OR "transparency_log_entries"."prev_hash" IS NOT NULL)),
	CONSTRAINT "transparency_log_entries_scope_check" CHECK (("transparency_log_entries"."leaf_kind" IN ('root_identity_pop', 'user_device_state_head') AND "transparency_log_entries"."user_id" IS NOT NULL AND "transparency_log_entries"."organization_id" IS NULL) OR ("transparency_log_entries"."leaf_kind" NOT IN ('root_identity_pop', 'user_device_state_head') AND "transparency_log_entries"."organization_id" IS NOT NULL AND "transparency_log_entries"."user_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "transparency_log_object_tips" (
	"log_id" text NOT NULL,
	"object_key" text NOT NULL,
	"latest_leaf_index" bigint NOT NULL,
	"latest_leaf_kind" text NOT NULL,
	"latest_lineage_hash" text NOT NULL,
	"is_terminal" boolean DEFAULT false NOT NULL,
	"tip_state" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "transparency_log_object_tips_pkey" PRIMARY KEY("log_id","object_key"),
	CONSTRAINT "transparency_log_object_tips_key_non_empty" CHECK (char_length("transparency_log_object_tips"."object_key") >= 1),
	CONSTRAINT "transparency_log_object_tips_leaf_index_range" CHECK ("transparency_log_object_tips"."latest_leaf_index" >= 0 AND "transparency_log_object_tips"."latest_leaf_index" <= 9007199254740991),
	CONSTRAINT "transparency_log_object_tips_kind_check" CHECK ("transparency_log_object_tips"."latest_leaf_kind" IN ('root_identity_pop', 'user_device_state_head', 'principal_policy_head', 'access_manifest_head', 'document_content_key_bundle', 'attachment_binding_event', 'purge_proof', 'document_content_head')),
	CONSTRAINT "transparency_log_object_tips_lineage_hash_hex" CHECK ("transparency_log_object_tips"."latest_lineage_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_log_object_tips_state_object" CHECK (COALESCE(jsonb_typeof("transparency_log_object_tips"."tip_state") = 'object' AND ("transparency_log_object_tips"."tip_state"->>'commitmentHash') = "transparency_log_object_tips"."latest_lineage_hash" AND ((("transparency_log_object_tips"."tip_state"->>'kind') = 'counter' AND ("transparency_log_object_tips"."tip_state"->>'leafKind') = "transparency_log_object_tips"."latest_leaf_kind" AND "transparency_log_object_tips"."latest_leaf_kind" IN ('access_manifest_head', 'document_content_key_bundle', 'document_content_head') AND NOT "transparency_log_object_tips"."is_terminal") OR (("transparency_log_object_tips"."tip_state"->>'kind') = 'keyed_counter' AND ("transparency_log_object_tips"."tip_state"->>'leafKind') = "transparency_log_object_tips"."latest_leaf_kind" AND "transparency_log_object_tips"."latest_leaf_kind" IN ('user_device_state_head', 'principal_policy_head') AND NOT "transparency_log_object_tips"."is_terminal") OR (("transparency_log_object_tips"."tip_state"->>'kind') = 'slot' AND jsonb_typeof("transparency_log_object_tips"."tip_state"->'leafKind') IS NULL AND "transparency_log_object_tips"."latest_leaf_kind" = 'attachment_binding_event' AND NOT "transparency_log_object_tips"."is_terminal") OR (("transparency_log_object_tips"."tip_state"->>'kind') = 'terminal' AND ("transparency_log_object_tips"."tip_state"->>'leafKind') = "transparency_log_object_tips"."latest_leaf_kind" AND "transparency_log_object_tips"."latest_leaf_kind" IN ('root_identity_pop', 'purge_proof') AND "transparency_log_object_tips"."is_terminal")), false))
);
--> statement-breakpoint
CREATE TABLE "transparency_log_pending_leaves" (
	"pending_seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "transparency_log_pending_leaves_pending_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"log_id" text NOT NULL,
	"leaf_kind" text NOT NULL,
	"object_key" text NOT NULL,
	"organization_id" uuid,
	"user_id" uuid,
	"leaf_hash" text NOT NULL,
	"canonical_leaf_json" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"sequenced_leaf_index" bigint,
	"quarantine_reason" text,
	"enqueued_at" timestamp DEFAULT now() NOT NULL,
	"processed_at" timestamp,
	CONSTRAINT "transparency_log_pending_leaves_kind_check" CHECK ("transparency_log_pending_leaves"."leaf_kind" IN ('root_identity_pop', 'user_device_state_head', 'principal_policy_head', 'access_manifest_head', 'document_content_key_bundle', 'attachment_binding_event', 'purge_proof', 'document_content_head')),
	CONSTRAINT "transparency_log_pending_leaves_object_key_non_empty" CHECK (char_length("transparency_log_pending_leaves"."object_key") >= 1),
	CONSTRAINT "transparency_log_pending_leaves_leaf_hash_hex" CHECK ("transparency_log_pending_leaves"."leaf_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_log_pending_leaves_json_non_empty" CHECK (char_length("transparency_log_pending_leaves"."canonical_leaf_json") >= 2),
	CONSTRAINT "transparency_log_pending_leaves_scope_check" CHECK (("transparency_log_pending_leaves"."leaf_kind" IN ('root_identity_pop', 'user_device_state_head') AND "transparency_log_pending_leaves"."user_id" IS NOT NULL AND "transparency_log_pending_leaves"."organization_id" IS NULL) OR ("transparency_log_pending_leaves"."leaf_kind" NOT IN ('root_identity_pop', 'user_device_state_head') AND "transparency_log_pending_leaves"."organization_id" IS NOT NULL AND "transparency_log_pending_leaves"."user_id" IS NULL)),
	CONSTRAINT "transparency_log_pending_leaves_status_check" CHECK (("transparency_log_pending_leaves"."status" = 'pending' AND "transparency_log_pending_leaves"."sequenced_leaf_index" IS NULL AND "transparency_log_pending_leaves"."quarantine_reason" IS NULL AND "transparency_log_pending_leaves"."processed_at" IS NULL) OR ("transparency_log_pending_leaves"."status" = 'sequenced' AND "transparency_log_pending_leaves"."sequenced_leaf_index" IS NOT NULL AND "transparency_log_pending_leaves"."sequenced_leaf_index" >= 0 AND "transparency_log_pending_leaves"."sequenced_leaf_index" <= 9007199254740991 AND "transparency_log_pending_leaves"."quarantine_reason" IS NULL AND "transparency_log_pending_leaves"."processed_at" IS NOT NULL) OR ("transparency_log_pending_leaves"."status" = 'quarantined' AND "transparency_log_pending_leaves"."sequenced_leaf_index" IS NULL AND "transparency_log_pending_leaves"."quarantine_reason" IS NOT NULL AND char_length("transparency_log_pending_leaves"."quarantine_reason") >= 1 AND "transparency_log_pending_leaves"."processed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "transparency_log_tiles" (
	"log_id" text NOT NULL,
	"tile_level" integer NOT NULL,
	"tile_index" bigint NOT NULL,
	"tile_width" integer NOT NULL,
	"hashes_hex" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "transparency_log_tiles_pkey" PRIMARY KEY("log_id","tile_level","tile_index"),
	CONSTRAINT "transparency_log_tiles_level_range" CHECK ("transparency_log_tiles"."tile_level" >= 0 AND "transparency_log_tiles"."tile_level" <= 7),
	CONSTRAINT "transparency_log_tiles_index_range" CHECK ("transparency_log_tiles"."tile_index" >= 0 AND "transparency_log_tiles"."tile_index" <= 9007199254740991),
	CONSTRAINT "transparency_log_tiles_width_range" CHECK ("transparency_log_tiles"."tile_width" >= 1 AND "transparency_log_tiles"."tile_width" <= 256),
	CONSTRAINT "transparency_log_tiles_hashes_hex_check" CHECK (char_length("transparency_log_tiles"."hashes_hex") = "transparency_log_tiles"."tile_width" * 64 AND "transparency_log_tiles"."hashes_hex" ~ '^[0-9a-f]+$')
);
--> statement-breakpoint
CREATE TABLE "transparency_logs" (
	"log_id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"log_key_fingerprint" text NOT NULL,
	"c2sp_log_vkey" text,
	"sequenced_tree_size" bigint DEFAULT 0 NOT NULL,
	"sequenced_log_root" text NOT NULL,
	"signed_tree_size" bigint DEFAULT 0 NOT NULL,
	"signed_checkpoint" jsonb,
	"witnessed_tree_size" bigint DEFAULT 0 NOT NULL,
	"witnessed_checkpoint" jsonb,
	"witnessed_at" timestamp,
	"genesis_tree_size" bigint DEFAULT 0 NOT NULL,
	"genesis_log_root" text NOT NULL,
	"source_checkpoint" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "transparency_logs_id_non_empty" CHECK (char_length("transparency_logs"."log_id") >= 1),
	CONSTRAINT "transparency_logs_status_check" CHECK ("transparency_logs"."status" IN ('draft', 'active', 'frozen', 'retired', 'aborted')),
	CONSTRAINT "transparency_logs_key_fp_hex" CHECK ("transparency_logs"."log_key_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_logs_c2sp_vkey_check" CHECK ("transparency_logs"."c2sp_log_vkey" IS NULL OR char_length("transparency_logs"."c2sp_log_vkey") >= 1),
	CONSTRAINT "transparency_logs_sequenced_size_range" CHECK ("transparency_logs"."sequenced_tree_size" >= 0 AND "transparency_logs"."sequenced_tree_size" <= 9007199254740991),
	CONSTRAINT "transparency_logs_sequenced_root_hex" CHECK ("transparency_logs"."sequenced_log_root" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_logs_signed_size_order" CHECK ("transparency_logs"."signed_tree_size" >= 0 AND "transparency_logs"."signed_tree_size" <= "transparency_logs"."sequenced_tree_size"),
	CONSTRAINT "transparency_logs_witnessed_size_order" CHECK ("transparency_logs"."witnessed_tree_size" >= 0 AND "transparency_logs"."witnessed_tree_size" <= "transparency_logs"."signed_tree_size"),
	CONSTRAINT "transparency_logs_genesis_size_range" CHECK ("transparency_logs"."genesis_tree_size" >= 0 AND "transparency_logs"."genesis_tree_size" <= 9007199254740991 AND ("transparency_logs"."status" IN ('draft', 'aborted') OR "transparency_logs"."genesis_tree_size" <= "transparency_logs"."sequenced_tree_size")),
	CONSTRAINT "transparency_logs_genesis_root_hex" CHECK ("transparency_logs"."genesis_log_root" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transparency_logs_signed_checkpoint_check" CHECK (("transparency_logs"."signed_checkpoint" IS NOT NULL OR "transparency_logs"."signed_tree_size" = 0) AND ("transparency_logs"."signed_checkpoint" IS NULL OR COALESCE(jsonb_typeof("transparency_logs"."signed_checkpoint") = 'object' AND ("transparency_logs"."signed_checkpoint"->>'logId') = "transparency_logs"."log_id" AND jsonb_typeof("transparency_logs"."signed_checkpoint"->'treeSize') = 'number' AND ("transparency_logs"."signed_checkpoint"->>'treeSize') = "transparency_logs"."signed_tree_size"::text, false))),
	CONSTRAINT "transparency_logs_witnessed_checkpoint_check" CHECK (("transparency_logs"."witnessed_checkpoint" IS NOT NULL OR "transparency_logs"."witnessed_tree_size" = 0) AND (("transparency_logs"."witnessed_checkpoint" IS NULL) = ("transparency_logs"."witnessed_at" IS NULL)) AND ("transparency_logs"."witnessed_checkpoint" IS NULL OR COALESCE(jsonb_typeof("transparency_logs"."witnessed_checkpoint") = 'object' AND "transparency_logs"."signed_checkpoint" IS NOT NULL AND ("transparency_logs"."witnessed_checkpoint"->>'logId') = "transparency_logs"."log_id" AND jsonb_typeof("transparency_logs"."witnessed_checkpoint"->'treeSize') = 'number' AND ("transparency_logs"."witnessed_checkpoint"->>'treeSize') = "transparency_logs"."witnessed_tree_size"::text, false))),
	CONSTRAINT "transparency_logs_source_checkpoint_check" CHECK (("transparency_logs"."genesis_tree_size" = 0 OR "transparency_logs"."source_checkpoint" IS NOT NULL) AND ("transparency_logs"."source_checkpoint" IS NULL OR COALESCE(jsonb_typeof("transparency_logs"."source_checkpoint") = 'object' AND char_length("transparency_logs"."source_checkpoint"->>'sourceLogId') >= 1 AND jsonb_typeof("transparency_logs"."source_checkpoint"->'sourceTreeSize') = 'number' AND ("transparency_logs"."source_checkpoint"->>'sourceTreeSize') ~ '^[0-9]+$' AND ("transparency_logs"."source_checkpoint"->>'sourceLogRoot') ~ '^[0-9a-f]{64}$' AND jsonb_typeof("transparency_logs"."source_checkpoint"->'breakGlassDr') = 'boolean', false)))
);
--> statement-breakpoint
CREATE TABLE "user_root_identity_pops" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"suite" text NOT NULL,
	"identity_trust_domain" text NOT NULL,
	"root_signing_key_fingerprint" text NOT NULL,
	"root_recovery_key_fingerprint" text NOT NULL,
	"identity_bundle_fingerprint" text NOT NULL,
	"signed_at" text NOT NULL,
	"signature" text NOT NULL,
	"statement_hash" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_root_identity_pops_version_check" CHECK ("user_root_identity_pops"."version" = 1),
	CONSTRAINT "user_root_identity_pops_suite_check" CHECK ("user_root_identity_pops"."suite" = 'ml-dsa87-root-identity-pop-v1'),
	CONSTRAINT "user_root_identity_pops_trust_domain_check" CHECK (char_length("user_root_identity_pops"."identity_trust_domain") >= 1),
	CONSTRAINT "user_root_identity_pops_signing_fp_hex" CHECK ("user_root_identity_pops"."root_signing_key_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "user_root_identity_pops_recovery_fp_hex" CHECK ("user_root_identity_pops"."root_recovery_key_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "user_root_identity_pops_bundle_fp_hex" CHECK ("user_root_identity_pops"."identity_bundle_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "user_root_identity_pops_signed_at_format" CHECK ("user_root_identity_pops"."signed_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
	CONSTRAINT "user_root_identity_pops_signature_non_empty" CHECK (char_length("user_root_identity_pops"."signature") >= 1),
	CONSTRAINT "user_root_identity_pops_statement_hash_hex" CHECK ("user_root_identity_pops"."statement_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "transparency_log_entries" ADD CONSTRAINT "transparency_log_entries_log_id_transparency_logs_log_id_fk" FOREIGN KEY ("log_id") REFERENCES "public"."transparency_logs"("log_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transparency_log_object_tips" ADD CONSTRAINT "transparency_log_object_tips_log_id_transparency_logs_log_id_fk" FOREIGN KEY ("log_id") REFERENCES "public"."transparency_logs"("log_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transparency_log_pending_leaves" ADD CONSTRAINT "transparency_log_pending_leaves_log_id_transparency_logs_log_id_fk" FOREIGN KEY ("log_id") REFERENCES "public"."transparency_logs"("log_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transparency_log_tiles" ADD CONSTRAINT "transparency_log_tiles_log_id_transparency_logs_log_id_fk" FOREIGN KEY ("log_id") REFERENCES "public"."transparency_logs"("log_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_root_identity_pops" ADD CONSTRAINT "user_root_identity_pops_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transparency_log_entries_object_idx" ON "transparency_log_entries" USING btree ("log_id","object_key","leaf_index");--> statement-breakpoint
CREATE UNIQUE INDEX "transparency_log_entries_leaf_hash_idx" ON "transparency_log_entries" USING btree ("log_id","leaf_hash");--> statement-breakpoint
CREATE INDEX "transparency_log_entries_org_idx" ON "transparency_log_entries" USING btree ("log_id","organization_id","leaf_index") WHERE "transparency_log_entries"."organization_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "transparency_log_entries_user_idx" ON "transparency_log_entries" USING btree ("log_id","user_id","leaf_index") WHERE "transparency_log_entries"."user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "transparency_log_pending_leaves_drain_idx" ON "transparency_log_pending_leaves" USING btree ("log_id","pending_seq") WHERE "transparency_log_pending_leaves"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "transparency_log_pending_leaves_object_pending_idx" ON "transparency_log_pending_leaves" USING btree ("log_id","object_key","pending_seq") WHERE "transparency_log_pending_leaves"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "transparency_log_pending_leaves_quarantined_idx" ON "transparency_log_pending_leaves" USING btree ("log_id","object_key","pending_seq") WHERE "transparency_log_pending_leaves"."status" = 'quarantined';--> statement-breakpoint
CREATE UNIQUE INDEX "transparency_log_pending_leaves_sequenced_leaf_idx" ON "transparency_log_pending_leaves" USING btree ("log_id","sequenced_leaf_index") WHERE "transparency_log_pending_leaves"."status" = 'sequenced';--> statement-breakpoint
CREATE INDEX "transparency_logs_status_idx" ON "transparency_logs" USING btree ("status","log_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_root_identity_pops_statement_hash_idx" ON "user_root_identity_pops" USING btree ("statement_hash");