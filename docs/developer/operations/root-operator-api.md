# Root Operator API

The `/root` routes serve internal staff and technical support only. They are
registered in the protocol operation registry and the generated OpenAPI
contract, so the
[root console](../client-sdk/configuration/services.md#root-operator-lookups)
reaches them through the typed client; access is enforced by the API, never by
the client.

## Routes

| Capability | Route |
| --- | --- |
| List platform identities (newest first, cursor paged; optional filters: `fingerprint`, the first 8–64 lowercase hex characters of a signing key fingerprint, exact `userId`, and `rootOnly`; each summary includes `suspendedAt` and `deletedAt`) | `GET /root/identities` |
| Get one identity with its last activity, `suspendedAt`, `deletedAt`, live sessions, and device chain size (states, compact JSON bytes, active and removed devices, key epoch) | `GET /root/identities/:userId` |
| List an identity's organizations with roster status, sync pause, seat holding, and billing standing | `GET /root/identities/:userId/organizations` |
| Page platform organizations newest first, optionally narrowed to one exact organization ID (names are encrypted, so there is no name search) | `GET /root/organizations` |
| Read an organization's group bindings, roster and open-seat counts, persisted billing (including purge progress), Stripe binding and latest 50 billing events | `GET /root/organizations/:organizationId` |
| Page an organization's roster identities, including disabled entries, with each member's sync pause and seat holding | `GET /root/organizations/:organizationId/identities` |
| Read an organization's synced data usage | `GET /root/organizations/:organizationId/data-usage` |
| Page synced data usage by organization, newest organizations first, with the same exact-ID filter | `GET /root/reports/data-usage` |
| Report billing and storage maintenance trouble across organizations: failing, overdue or lapsed-lease Stripe seat syncs, failed or overdue trial expiries, overdue or lapsed purges, trials ending and purges falling due within seven days, and `count_document_updates` trigger status plus any update-count drift across the 1,000 most recently updated documents (each section capped at 50 rows) | `GET /root/reports/ops-health` |
| Page an organization's stored RevenueCat webhook deliveries newest first by event time, whatever their outcome: those resolved to it (`role: target`) and the `TRANSFER`s that moved a purchase away from it (`role: source`) | `GET /root/organizations/:organizationId/revenuecat-events` |
| Page RevenueCat deliveries across organizations that resolved to none or that the handler ignored (`disposition`: `unmatched`, `ignored`, or `both`) | `GET /root/reports/revenuecat-events` |
| List the [scheduled jobs](#scheduled-jobs) with their steps, UTC cron schedules, next and previous firings, latest run, last success and failure, and health | `GET /root/jobs` |
| Page a scheduled job's runs newest first (optional `status`: `running`, `succeeded`, or `failed`, which includes abandoned runs) | `GET /root/jobs/:jobId/runs` |
| Read one run with each step's status, duration, counts, and error, and the console output its steps wrote | `GET /root/jobs/:jobId/runs/:runId` |
| Page pending blob deletion lifecycle metadata across organizations, ordered by blob ID (optional filters: `cursor`, `limit` default 50 / max 100, and exact `organizationId`) | `GET /root/blobs/pending-deletion` |
| Page recorded operator actions newest first, optionally only those involving one identity or organization (`subjectId`); each page also names the designated operator organization (`operatorOrganizationId`) | `GET /root/audit-events` |
| Suspend a non-root, non-deleted identity: refuse its sign-in and revoke every live session (409 for an administrator of the operator organization or a deleted identity) | `PUT /root/identities/:userId/suspension` |
| Lift a suspension so the identity's devices can sign in again (409 for a deleted identity) | `DELETE /root/identities/:userId/suspension` |

## Scheduled jobs

The API's scheduled work runs as Cloudflare Cron triggers. Each trigger in
[`wrangler.jsonc`](../../../packages/api/wrangler.jsonc) runs one job from the
[job catalog](../../../packages/api/src/jobs/catalog.ts), which names the job's
steps in run order; a test keeps the two in step. Schedules are fixed in code:
the root console shows them but cannot change them.

Every invocation is recorded in `job_runs`. The row is written as `running`
before the first step and completed when the last step ends, so a run the
platform stopped still leaves a row; one still running 20 minutes after it
started is reported as `abandoned`. Each step records its status, duration,
every number in its summary (as `counts`), and what it threw. Console output a
step writes is captured with `AsyncLocalStorage`, so requests the same isolate
serves meanwhile are never mixed in. Output is capped at 200 lines and 64 KiB
per run, each line at 4,000 characters. The Worker's secrets (the Healthchecks
ping URL, database URL and password, Stripe, RevenueCat, and S3 keys,
`TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` and its nested seeds, and the
server HMAC keys) are redacted from the output and from recorded errors. A
value shorter than eight characters is left as is, since it would match by
chance; deployed secrets are far longer.
Recording never stops a job: a run whose row cannot be written still runs, and
the failure is reported to diagnostics.

A job is `late` when no run started for a firing more than five minutes past,
even while a run from an earlier firing is still going,
`failing` when its latest run failed or was abandoned, `running`, `healthy`, or
`neverRun` when nothing is recorded (as in local development, where no Cron
trigger fires). The storage job's last step prunes successful runs after 7 days
and every other run after 30. A run history cursor whose run was pruned between
pages is refused with `400`; reload the history from its first page.

## Root access

Root is membership of the **operator organization**: the one
[organization](../../glossary/principals.md#organization) designated in the
`operator_organization` table, whose boolean primary key admits a single row.
An identity holds root exactly while it is an administrator in that
organization's reserved Admins group at the group's current signed state, so:

- Granting and revoking root are ordinary signed Admins commits by the
  operator organization's administrators; the client admits a new member only
  on the administrator's direct trust in the newcomer's identity link. Being a
  member without being an administrator confers nothing, nothing else confers
  root, and with no designated organization no identity holds it.
- Every operator is on one roster and, as an administrator, can read its
  roster profiles. Roster profiles are end-to-end encrypted, so the server
  cannot name anyone; instead each audit page names the operator
  organization, and while that is the signed-in organization the root
  console's audit view names operators, and any other member an event
  targets, from the profiles on the device. People choose their own profile
  names, so each name is shown beside the key or ID it belongs to. Signed in
  elsewhere, the view shows only keys and says where the names come from.
- `requireRoot`, which runs after `requireAuth` on every route here, also
  applies the operator organization's per-member two-factor requirement: a
  session the organization requires a second factor of, and that did not pass
  one, is refused with 403 and code `organization_two_factor_required`.
- `GET /root/identities` reports `isRoot` and filters on `rootOnly` by the same
  administration, `POST /auth/verify` returns it as `isRoot`, and suspension
  refuses an operator.

The API CLI's `designate-operator-org` command (wrapped by
[`scripts/admin/designateOperatorOrg.sh`](../../../scripts/admin/designateOperatorOrg.sh))
makes the designation; replacing a designated organization needs `--replace`.
It refuses anyone's personal organization or the replacement provisioned for
one (an owner cannot be removed from their personal organization's Admins), an
organization being or already purged or past its purge date, one funded by a
payment provider or with a checkout Stripe could still settle (one started
within the last day), and one in a trial or holding sync seats, so designate
an organization before starting its trial. It then gives the
organization a sync entitlement that never lapses (`active`, with no provider,
period, or trial; checkout, trials, and native purchases all refuse an active
organization) and a sync seat for every current member. From then on the
operator organization licenses one seat per member, however many there are,
rather than a plan's fixed seats. A replaced organization's entitlement lapses
as a revoked subscription's does: its seats are released in the seat ledger,
and it may be purged after the usual grace. Purge never claims the designated
organization, even if its billing lapsed anyway, since purging it would delete
the membership every root check reads. RevenueCat and Stripe events for it are
ignored, so no provider can replace its entitlement with one that lapses. See
the [API CLI](../../../packages/api-cli/README.md#designate-operator-org).

`users.last_active_at` is written by the session middleware's throttled
activity path so operators can see when an identity was last seen.

## Audit trail

Every root handler records a `root_audit_events` row — actor, operation id,
target identity or [organization](../../glossary/principals.md#organization),
applied filters, and request IP — before it reads or changes anything it serves.
A listing narrowed by an exact identifier (a user ID, a full signing key
fingerprint, an organization ID search, a pending-blob-deletion
`organizationId` filter, or an audit-trail subject) names that
identity or organization as its target, so it appears in that subject's audit
trail. A request whose row cannot be written fails with a 500 instead of being answered
unrecorded, and a suspension it carried is not applied; requests refused by
`requireAuth` or `requireRoot` record nothing, while a suspension the route
itself refuses is still recorded.

Changes to who holds root are recorded in the transaction that makes them. A
signed Admins commit on the operator organization records `root.access.grant`
for each administrator it adds and `root.access.revoke` for each it removes,
with the commit's signer as the actor and the organization as target. The
CLI's designation records `root.operatorOrganization.designate` and the grants
and revokes it implies (administrators of the new organization who were not
administrators of the replaced one, and the reverse), with no actor. Group
commits and designations both lock the organization's read-model head before
reading its Admins, so neither misses the other's changes.

Self-service account deletion (`DELETE /auth/account`) also appends an
`auth.account.delete` row to `root_audit_events` inside the tombstoning
transaction, recording the deleted user as both actor and target, their
personal organization as `targetOrganizationId`, and the request IP.

## Account suspension

Suspension sets `users.suspended_at`, then revokes the identity's live
sessions. `POST /auth/verify` refuses a suspended identity's valid signature
with 403 and code `account_suspended`, which clients treat as terminal rather
than renewing. Verify re-reads the flag after it stores the new session and
revokes that session if a suspension committed meanwhile, so a sign-in racing
the sweep cannot survive it. A sweep that fails answers 500 and can be
repeated; meanwhile `requireAuth` re-reads `users.suspended_at` on its
throttled activity path (about once a minute per session), in the same
statement that stamps `users.last_active_at` for an unsuspended identity, so a
session the sweep missed is refused within one activity interval. A failed
check fails the request rather than admitting it. Websocket ticket upgrades
and session liveness rechecks read the same flag, so a missed session's
sockets close on their next check.

## Account deletion

Self-service account deletion permanently tombstones the user by setting
`users.deleted_at` (surfaced as `deletedAt` on `RootIdentitySummary`), revoking
every live session, and scheduling immediate purge of the personal organization.
Both `PUT /root/identities/:userId/suspension` and
`DELETE /root/identities/:userId/suspension` refuse deleted identities with
`409`, and `POST /auth/verify` refuses a deleted identity's valid signature
with `403` and code `account_deleted`, which clients treat as terminal.
