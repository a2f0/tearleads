-- User-targeted principal member envelopes and direct-user container KEK wraps
-- target the recipient's active per-device user encryption key epoch rather
-- than their root recovery key (#3580). Principal member envelopes now sign
-- `userDeviceStateHash` and `userKeyEpoch` into `memberEnvelopesRoot`, and
-- container access manifests and event bodies sign `referencedUserDeviceHeads`.
--
-- This is a signed-shape flag day (see "Signed-shape invariants" in
-- docs/developer/api/api-persistence.md) and breaks expand-then-contract on
-- purpose: no default can stand for signed user-device state hashes and key
-- epochs on pre-existing rows, and no migration can re-sign historical states.
-- Deploy this only through a greenfield reset, which stops old writers before
-- dropping data, applies this to empty tables, and then publishes the new API.
ALTER TABLE "access_manifests" ADD COLUMN "referenced_user_device_heads" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "principal_member_envelopes" ADD COLUMN "user_device_state_hash" text NOT NULL;--> statement-breakpoint
ALTER TABLE "principal_member_envelopes" ADD COLUMN "user_key_epoch" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "principal_member_envelopes" ADD CONSTRAINT "principal_member_envelopes_user_key_epoch_range" CHECK ("principal_member_envelopes"."user_key_epoch" >= 1 AND "principal_member_envelopes"."user_key_epoch" <= 9007199254740991 AND "principal_member_envelopes"."user_key_epoch" = CAST("principal_member_envelopes"."user_key_epoch" AS BIGINT));
