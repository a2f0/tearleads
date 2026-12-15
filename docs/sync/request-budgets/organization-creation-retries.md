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
preserve newer local state. A later HTTP rejection cannot disprove an earlier
commit, so attempts do not expire automatically. Generic 400/409 failures,
disabled or removed membership, missing billing and scheduled deletion retain
the attempt: those states do not prove irreversible loss.

Only a validated `410 organization_creation_purged` or a post-replay
`409 user_key_epoch_stale` releases the exact pending attempt. For `410`, the
server first verifies the current signer and the stored user and full-request
hash, then certifies irreversible purge; the SDK returns failure without sending
another POST so the next deliberate create can start a fresh operation. For
`409 user_key_epoch_stale`, replay checks run first so an already-committed
create still replays; when no replay exists, the server certifies non-commit
and the SDK refreshes its device chain and rebuilds the request with the new
user key epoch. Purge discards the retained bootstrap response, keeping its
binding metadata for that refusal. See the API
[terminal-binding regression](../../../packages/api/src/routes/organizations/createOrganization.terminalBinding.test.ts)
and Rust engine
[org-create retry tests](../../../packages/core/crates/tearleads-engine/src/admin_org_create_tests.rs).

The intent includes identity keys, names and system-container specifications.
Changed inputs start a different intent, not a retry; a host upgrade changing
those inputs can leave the previous attempt pending. Other permanently unusable
artifacts can also remain pending; no public cancellation or expiry is provided.
Prechange local tables and API databases require the greenfield reset; the
`.tbu` backup format (version 19, rejecting all pre-v19 archives) refuses
backups that could restore the obsolete provisioning table.
See the API
[replay regression](../../../packages/api/src/routes/organizations/createOrganization.replay.test.ts)
and Rust engine
[org-create retry tests](../../../packages/core/crates/tearleads-engine/src/admin_org_create_tests.rs).
