# Organization creation retries

Part of the [request budgets](../request-budgets.md), kept apart for that
document's size.

An ordinary create persists its signed request before sending `POST /organizations`.
After a lost response, identical user and creation inputs resume that request,
including after SQLite reopens. A matching server receipt adopts the original
organization instead of creating another. Local acknowledgement completes the
attempt atomically with bootstrap; a later identical create is then a new operation.

Discovery can expose the root before acknowledgement. That does not complete
or abandon the attempt: the next identical create is still a retry and must
preserve newer local state. Once an explicit membership listing
(`GET /organization-memberships`) or an applied organization read model
(`GET /organizations/{id}/read-model`) reports the organization locally, its
ordinary intent-keyed attempt is removed so a later deliberate create with the
same inputs mints a new organization instead of reusing the completed one;
replacement and native-restore attempts (`creation_intent IS NULL`) remain
until their finalization or claim completes. A later HTTP rejection cannot
disprove an earlier commit, so attempts do not expire automatically. Generic
400/409 failures, disabled or removed membership, missing billing and scheduled
deletion retain the attempt: those states do not prove irreversible loss.

Of the server's answers, only a validated `410 organization_creation_purged` or
a post-replay `409 user_key_epoch_stale` releases the exact pending attempt. For
`410`, the server first verifies the current signer and the stored user and
full-request hash, then certifies irreversible purge; the SDK returns failure
without sending another POST so the next deliberate create can start a fresh
operation. For `409 user_key_epoch_stale`, replay checks run first so an
already-committed create still replays; when no replay exists, the server
certifies non-commit and the SDK refreshes its device chain and rebuilds the
request with the new user key epoch. Purge discards the retained bootstrap
response, keeping its binding metadata for that refusal. See the API
[terminal-binding
regression](../../../packages/api/src/routes/organizations/creation/createOrganization.terminalBinding.test.ts)
and Rust engine [org-create retry
tests](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_org_create_tests.rs).

The client also drops an attempt by itself when the user's key has changed since
the request was stored, as it does when a device is removed. The request is
wrapped for the key that the removed device still holds, so once the client has
read the removal it sends a new request with the new key instead. It remembers
the removal even if the server then withholds the new key, and sends nothing
until it has that key. If an ordinary create had been committed and its answer
lost, the user keeps it as a second, empty organization. For a replacement the
server returns the one it has linked.
A native subscription restore keeps its attempt until the subscription is
claimed. No client starts one through the engine today. One that does has to
claim the organization of the newest attempt, because the same rule applies.

The intent includes identity keys, names and system-container specifications.
Changed inputs start a different intent, not a retry; a host upgrade changing
those inputs can leave the previous attempt pending. Other permanently unusable
artifacts can also remain pending; no public cancellation or expiry is provided.
Prechange local tables and API databases require the greenfield reset; the
`.tbu` backup format (version 19, rejecting all pre-v19 archives) refuses
backups that could restore the obsolete provisioning table.
See the API
[replay regression](../../../packages/api/src/routes/organizations/creation/createOrganization.replay.test.ts)
and Rust engine
[org-create retry tests](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_org_create_tests.rs).
