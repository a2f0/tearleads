CREATE TABLE "user_device_states" (
	"user_id" uuid NOT NULL,
	"version" bigint NOT NULL,
	"state_hash" text NOT NULL,
	"prev_state_hash" text,
	"key_epoch" bigint NOT NULL,
	"user_encryption_key_fingerprint" text NOT NULL,
	"user_encryption_public_key" text,
	"state" jsonb NOT NULL,
	"key_envelopes" jsonb,
	"sealed_user_keyring" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_device_states_user_id_version_pk" PRIMARY KEY("user_id","version"),
	CONSTRAINT "user_device_states_version_range" CHECK ("user_device_states"."version" >= 1 AND "user_device_states"."version" <= 9007199254740991),
	CONSTRAINT "user_device_states_key_epoch_range" CHECK ("user_device_states"."key_epoch" >= 1 AND "user_device_states"."key_epoch" <= "user_device_states"."version")
);
--> statement-breakpoint
CREATE TABLE "user_devices" (
	"user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"signing_public_key" text NOT NULL,
	"signing_key_fingerprint" text NOT NULL,
	"encapsulation_public_key" text NOT NULL,
	"encapsulation_key_fingerprint" text NOT NULL,
	"added_at" text NOT NULL,
	"added_version" bigint NOT NULL,
	"removed_version" bigint,
	CONSTRAINT "user_devices_user_id_device_id_pk" PRIMARY KEY("user_id","device_id")
);
--> statement-breakpoint
ALTER TABLE "user_device_states" ADD CONSTRAINT "user_device_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_device_states_user_state_hash_idx" ON "user_device_states" USING btree ("user_id","state_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "user_devices_signing_key_fingerprint_idx" ON "user_devices" USING btree ("signing_key_fingerprint");