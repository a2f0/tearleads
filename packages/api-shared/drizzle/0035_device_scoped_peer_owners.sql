ALTER TABLE "document_peer_owners" ADD COLUMN "owner_device_id" text;--> statement-breakpoint
ALTER TABLE "document_peer_owners" ADD COLUMN "owner_key_fingerprint" text;--> statement-breakpoint
-- Backfill each existing peer owner from the lowest-sequence update spanning
-- that (document_id, peer_id), matching `parse_artifact_signer` in
-- `tearleads-core`: `device:<uuid>:<state_hash>` canonicalizes to `<uuid>`,
-- any other non-empty signer device name canonicalizes to `'root'`, and any
-- peer whose earliest update lacks a write header matching `owner_user_id`
-- (or has no spans) gets empty strings so `judge_document_peer_spans` fails
-- closed instead of allowing a later update's author to inherit ownership.
UPDATE "document_peer_owners" AS "dpo"
SET
	"owner_device_id" = COALESCE("earliest"."owner_device_id", ''),
	"owner_key_fingerprint" = COALESCE("earliest"."owner_key_fingerprint", '')
FROM (
	SELECT
		"p"."document_id",
		"p"."peer_id",
		"first_hdr"."owner_device_id",
		"first_hdr"."owner_key_fingerprint"
	FROM "document_peer_owners" AS "p"
	LEFT JOIN LATERAL (
		SELECT
			CASE
				WHEN "h"."header"->>'writerUserId' = "p"."owner_user_id"::text
					AND COALESCE("h"."header"->>'writerKeyFingerprint', '') <> ''
					AND char_length("h"."header"->>'writerDeviceId') = 108
					AND "h"."header"->>'writerDeviceId' ~ '^device:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{64}$'
					THEN substring("h"."header"->>'writerDeviceId' FROM '^device:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[0-9a-f]{64}$')
				WHEN "h"."header"->>'writerUserId' = "p"."owner_user_id"::text
					AND COALESCE("h"."header"->>'writerKeyFingerprint', '') <> ''
					AND "h"."header"->>'writerDeviceId' IS NOT NULL
					THEN 'root'
				ELSE ''
			END AS "owner_device_id",
			CASE
				WHEN "h"."header"->>'writerUserId' = "p"."owner_user_id"::text
					AND COALESCE("h"."header"->>'writerKeyFingerprint', '') <> ''
					AND "h"."header"->>'writerDeviceId' IS NOT NULL
					THEN "h"."header"->>'writerKeyFingerprint'
				ELSE ''
			END AS "owner_key_fingerprint"
		FROM "document_update_spans" AS "s"
		INNER JOIN "document_updates" AS "u" ON "u"."id" = "s"."update_id"
		LEFT JOIN "document_content_write_headers" AS "h" ON "h"."update_id" = "u"."id"
		WHERE "s"."document_id" = "p"."document_id"
			AND "s"."peer_id" = "p"."peer_id"
		ORDER BY "u"."sequence" ASC
		LIMIT 1
	) AS "first_hdr" ON TRUE
) AS "earliest"
WHERE "dpo"."document_id" = "earliest"."document_id"
	AND "dpo"."peer_id" = "earliest"."peer_id";--> statement-breakpoint
ALTER TABLE "document_peer_owners" ALTER COLUMN "owner_device_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "document_peer_owners" ALTER COLUMN "owner_key_fingerprint" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "organization_billing_replacement_org_idx" ON "organization_billing" USING btree ("replacement_organization_id") WHERE "organization_billing"."replacement_organization_id" is not null;
