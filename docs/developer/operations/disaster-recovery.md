# Disaster recovery

What to do when a tier's server state is lost, damaged, or compromised, and
what every device does next. A behavior that links a scenario is established by
[chaos-monkey](../../../packages/chaos-monkey/README.md); one marked
*untested* has no scenario yet. Open gaps are tracked in
[#3625](https://github.com/a2f0/tearleads/issues/3625).

## Devices are not caches

Each device keeps the signed state it has verified and a
[checkpoint](../../glossary/sync.md#checkpoint) of how far that state has
advanced. It refuses state behind its checkpoint as a rollback, and a
different state at its checkpoint as equivocation, because an honest server
never serves either. Restoring server storage to an earlier moment serves
exactly that, so to a device an honest restore and a rollback attack look the
same. Treat any restore as a change to every device, not only to the database.

Checkpoints survive a remote-state reset
([`remoteReset.trustAnchors.test.ts`](../../../packages/client-sdk/src/workflows/sync/remoteReset.trustAnchors.test.ts)),
so a dishonest API cannot replay old state later. Only purging the device's
local database clears them, which also discards that device's unsent edits
and its security history
([trusted user identity](../client-sdk/trusted-user-identity.md)).

The app does not list security incidents. A user with a stranded device sees
edits that do not sync.

## Where state lives

| Store | Holds | Owned by |
| --- | --- | --- |
| PlanetScale Postgres | Users, organizations, containers, documents, signed policy and access state, update history, and the discovery publication counter and cursor key (`drizzle` schema) | [`terraform/stacks/<tier>/postgres`](../../../terraform/stacks/prod/postgres/README.md) |
| `KeyValueStore` Durable Object | Sessions, WebSocket tickets, and remembered two-factor devices | API Worker |
| `RealtimeHub` Durable Object | Open WebSockets and their interest state | API Worker |
| R2 blob bucket | Encrypted attachment bytes | `terraform/stacks/<tier>/storage` |
| Worker secrets | Document sync cursor HMAC key and `TWO_FACTOR_SECRET_KEY`, generated once per tier into `.secrets/<tier>/worker.env` | [Deploy](../infrastructure.md#infrastructure-lifecycle) |
| Each device | Its SQLite database: decrypted content, outbox, verified signed state, checkpoints, identity pins, and the security-incident ledger | The user |

No stack in this repository configures a database backup schedule or
retention. Confirm what PlanetScale retains for the tier before relying on a
restore.

## Restoring the database to an earlier point

### What devices do

A restore puts back every row and sequence position the backup held. The
key-value store, blob bucket, and realtime hub keep what they held.

| Lost by the restore | Result | Scenario |
| --- | --- | --- |
| A committed edit | The writer's next edit is refused with `document_sync_dependency_uncommitted` and sends the lost operations again, so every device converges. Until then, fresh installs read the backup's text, a restart does not resend, and any other writer whose device read the lost edit is refused with `document_sync_peer_owned`. Those writers stay refused until the original writer edits again. If the dropped edit also rotated the document's content-key epoch (such as the first write after a revocation), the writer's next edit hits `409 Document content-key bundle missing` then `400` and wedges that writer on the document. | [`restoreLostWrite`](../../../packages/chaos-monkey/src/scenarios/restoreLostWrite.test.ts) |
| A revocation | The server grants the revoked reader again. The revoking device records `rollback` incidents and can neither write the folder nor revoke again. Every device that never saw the revocation, including any fresh install, writes to the restored grant, and the revoked reader reads it, with no incident anywhere. A fresh install can revoke again; the original device then records `equivocation` and stays stranded. | [`restoreRevocation`](../../../packages/chaos-monkey/src/scenarios/restoreRevocation.test.ts) |
| A group member removal | As for a revocation, and the removing device can no longer load its organization's groups. Re-applying the removal from a fresh install is untested. | [`restoreRevocation`](../../../packages/chaos-monkey/src/scenarios/restoreRevocation.test.ts) |
| Discovery positions | The publication counter rewinds. Without operator action, a reader that listed documents after the backup point never lists documents published at positions it already passed, even after a restart; a fresh install lists them. Rotating `drizzle.discovery_cursor_key` right after the restore invalidates stale cursors so existing readers replay discovery from the start and see newly created documents without a restart or fresh install. | [`restoreDiscovery`](../../../packages/chaos-monkey/src/scenarios/restoreDiscovery.test.ts), [`cursorHmacRotation`](../../../packages/chaos-monkey/src/scenarios/cursorHmacRotation.test.ts) |
| A document created after the backup point | The document is gone. Its creator keeps a local copy but treats the API's `404` as a deletion without a signed purge proof and cannot write it back. | [`restoreDiscovery`](../../../packages/chaos-monkey/src/scenarios/restoreDiscovery.test.ts) |
| An account registered after the backup point | The account's device cannot sign in again (`Unknown fingerprint`). | [`restoreAccount`](../../../packages/chaos-monkey/src/scenarios/restoreAccount.test.ts) |

### Before restoring

Prefer a forward repair. A restore cannot be made safe today: every
revocation and group removal after the backup point is undone for each device
that did not make it, and the devices that made them are stranded.

If a restore is unavoidable:

1. Record the backup point in UTC.
2. Keep the current database as a separate PlanetScale branch before
   restoring over it. It is the only record of the revocations, group
   removals, accounts, and documents committed after the backup point.
3. Restore.

### After restoring

1. From the kept branch, list every revocation and group member removal
   committed after the backup point, and who made it. Until each is re-applied,
   every device that did not make it treats the revoked reader as current, so
   tell those users before anyone writes something sensitive.
2. Ask each of those users to re-apply it from a fresh install of their
   identity. The device that originally made it stays stranded until its
   local database is purged.
3. Tell users with accounts created after the backup point that those accounts
   are gone. No supported path restores them or the data their devices hold.
4. Tell users whose documents were created after the backup point that the
   server no longer holds them. Their local copies cannot be written back; the
   content can only be copied into a new document.
5. Rotate `drizzle.discovery_cursor_key` immediately after the restore
   ([`cursorHmacRotation`](../../../packages/chaos-monkey/src/scenarios/cursorHmacRotation.test.ts))
   so existing readers' rewound cursors fail decryption and replay discovery
   from the start; without rotating it, existing readers miss documents created
   soon after the restore until a fresh install.

## Other losses

| Lost | Result | Scenario |
| --- | --- | --- |
| Key-value store | Every session and remembered two-factor device is gone. Each device's next request is refused with `session_refresh_required`, and a device whose user has no second factor signs in again with its own keys and continues, losing nothing. A user with two-factor turned on is signed out on every device (`two_factor_required`) until they enter a code; edits made meanwhile stay on the device and land once they do. | [`keyValueStoreLoss`](../../../packages/chaos-monkey/src/scenarios/keyValueStoreLoss.test.ts) |
| Blob bytes | Attachment rows and bindings survive. Devices that downloaded an attachment keep it, but none uploads it again: a fresh install is refused with `409 Blob bytes not found` and never shows it. Document text is unaffected. | [`blobLoss`](../../../packages/chaos-monkey/src/scenarios/blobLoss.test.ts) |
| Realtime hub | Open WebSockets close (`1012`) and all server-side interest state is wiped. Devices keep syncing by pull while disconnected, then mint a fresh ticket, reconnect, re-declare interest (the fresh hub authorizes only currently readable folders, dropping any revoked during the outage), and resume live hints with no incident. If the key-value store is lost at the same time, devices first renew sessions (`session_refresh_required`) and then reconnect cleanly. | [`realtimeHubLoss`](../../../packages/chaos-monkey/src/scenarios/realtimeHubLoss.test.ts) |
| Document sync cursor HMAC key | In-flight multi-page pulls fail with `409 document_sync_state_stale`, discard the stale continuation, and restart pagination under the new key without a restart or security incident. Stored `access_manifests.verification_mac` markers are retired and transparently re-verified and re-stamped on demand. | [`cursorHmacRotation`](../../../packages/chaos-monkey/src/scenarios/cursorHmacRotation.test.ts) |
| `TWO_FACTOR_SECRET_KEY` | It seals authenticator secrets and keys recovery-code hashes. Never rotate it on a live tier: no enrolled user could answer a second factor ([infrastructure](../infrastructure.md#infrastructure-lifecycle)). | None |

## A compromised API or database

The [threat model](../../security-guarantees/overview.md#threat-model) assumes
the server may be malicious. Devices detect forged or tampered signed state and
record a typed incident. They do not detect denial of service, omission, split
views between devices, replay to a device without a checkpoint, or identity
keys substituted on first contact
([security guarantees](../../security-guarantees/overview.md#short-answer)).
Per-device transport split views established by
[`splitView`](../../../packages/chaos-monkey/src/scenarios/splitView.test.ts)
behave accordingly: update omission corrupts no local plaintext, records no
false incidents, and converges on CRDT merge once honest serving resumes;
pre-revocation manifest replay is caught with `rollback` by a checkpointed
device (which refuses to write to the rolled-back grant and recovers without a
restart once honest, keeping the incident on its ledger), while an
uncheckpointed fresh install cannot detect replay by design, corrupts nothing,
and converges once honest.
Rows changed below the API behave this way, as
[`rowTampering`](../../../packages/chaos-monkey/src/scenarios/rowTampering.test.ts)
establishes:

| Tampered row | Result |
| --- | --- |
| A committed update's ciphertext | Devices that already hold the update are unaffected. A fresh install records `invalid_shape` and shows the document empty. Once the row is repaired, it converges without a restart. |
| A stored access manifest's signed state | Devices that already verified the manifest are unaffected. A fresh install records `hash_mismatch` and cannot open the document. Once the row is repaired, it converges without a restart. |

Putting the original rows back recovers every device without the restore gaps
above, so prefer it to a restore when the damaged rows are known and their
originals are available, for example from a backup. A device keeps each
incident on its ledger after the repair.

Recovering a compromised tier whose damage is unknown usually means restoring
a backup from before the compromise, which meets every restore gap above, so
treat each revocation made during the compromise window as undone. Rotate the
database logins. Rotating `TWO_FACTOR_SECRET_KEY` disables every enrolled
second factor, so weigh it against what the compromise exposed.
