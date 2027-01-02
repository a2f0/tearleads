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
([`sync_remote_reset_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_remote_reset_tests.rs)),
so a dishonest API cannot replay old state later. Only purging the device's
local database clears them, which also discards that device's unsent edits
and its security history
([trusted user identity](../client-sdk/trusted-user-identity.md)).

Each device lists its incidents in System Monitor's Security tab, with what each
code means and what to do about it. An alert in the app's pane raises new
incidents until the user dismisses it, and each identity dismisses its own. A
document or folder an incident names shows a banner until the local database is
purged. A `rollback` or `equivocation` asks the user to confirm with whoever
runs the server that it was restored. If it was, the user exports local changes
from Backup / Restore, then removes the identity in Identity Manager and
restores it from its recovery key, which purges the stranded local database. If
it was not, the user reports possible tampering and keeps the device, whose
checkpoints detected it. An incident with the operation `group.accepted` is
about a false group policy that an earlier version stored. It asks the user to
copy their notes and to start over from the recovery key. A backup of that
device does not contain the policy, but can name its checkpoint, so a device
that restores it records an incident about the true policy. An incident with the
operation `backup.checkpoint` says that a restored backup [had another or a
later state](../../backup-and-restore.md#how-far-the-server-had-got) than the
server shows. The device follows the server, and nobody has to start over. An
incident with the operation `document.content_key_rewind` says that the server
served an older content-key epoch for a document than this device had seen;
active writers re-encrypt under current folder keys and keep syncing without
starting over, while still recording the rewind so the user can confirm whether
a restore occurred. Other codes ask the user to report the incident, and say
what to do if the device
[remembers wrong keys](#a-device-that-remembers-wrong-keys). The System Monitor
support report includes the ledger's codes and object references but no
evidence hashes. A restore can also strand a device without recording an
incident; its user only sees edits that do not sync.

Where the Seed tab is shown (the demo profile, or developer mode), its
Disaster Recovery Fixtures section seeds a folder and notes and records the
incidents the restore and tampering scenarios produce against them, so the
Security tab can be reviewed without staging an attack. They look exactly like
real incidents, and only purging the device's local database removes them.

The Sync Refusals & Recovery Fixtures section seeds the refusal states a
restore can trigger:

- "Refusal: Incoming Update Quarantined" shows voided incoming updates.
- "Refusal: Original Writer Offline" is an edit built on a lost edit. The
  server refuses it with `document_sync_peer_owned`, which Explorer shows as
  `peer_ownership_terminal`, until the original writer's device syncs the
  document again and relays its lost operations (or, if that device is
  permanently gone, the collaborator saves a copy into a new document). The
  next sync then delivers it.

Lost blob bytes are coded as `409 blob_bytes_missing` and automatically
self-healed once any writable holder with intact local bytes is online or
reconnects (a dedicated UI seed fixture remains optional follow-up work).

### A device that remembers wrong keys

A device never replaces a verified (`link` or `self`) pin, and never replaces
an unverified `observed` pin with another `observed` answer
([trusted user identity](../client-sdk/trusted-user-identity.md)). If it has
remembered wrong keys for a person, no repair of the server, update, or restart
changes that on its own. It then refuses the person's real keys, and with them
every change to a group that the person is in (in that organization for an
org-scoped `observed` pin, or across all organizations for a global pin).
Neither the engine nor the app can tell this from a server that sends wrong
keys now, so the advice in the app begins with how to recognize it:

- The server is in order again, and changes to a group still fail with "user
  device state does not belong to the pinned root identity". Another admin, or
  another device of the same user, can change the group.
- A notice says that the group's key was not renewed. The Security tab lists
  "Person's keys refused", with the operation `principal.group.rotate`, and with
  `container.recipient.verify` for a change that the user made.

First, try the non-destructive path: ask the person for their real
[identity link](../client-sdk/trusted-user-identity.md#identity-links) through
a trusted channel and verify it on this device. If the wrong pin was an
unverified `observed` pin (global or organization-scoped), verifying the real
identity link supersedes it with a global `link` pin and clears superseded
organization-scoped rows without deleting local data — the in-app
[`WRONG_KEYS_GUIDANCE`](../../../packages/app/src/components/security-incidents/securityIncidentGuidance.ts)
banner leads with this step before the destructive steps below.

If verifying the link fails because the wrong keys are already pinned as `link`
or `self` — or if no verified identity link is available — use the destructive
recovery path on that device
([`PaneWrongIdentity.test.tsx`](../../../packages/app/src/shell/pane/tests/PaneWrongIdentity.test.tsx)
follows it):

1. Have the recovery key at hand. Without it, or another device that is signed
   in, the next steps lock the user out.
2. Copy changes that have not been sent to somewhere outside the app.
3. In Identity Manager, choose "Destroy Key Pair", and restore the identity
   from the recovery key. That deletes its local database, and the wrong keys
   with it.
4. Do not restore a backup that was made on this device while it held the wrong
   keys. It still contains them: restoring it onto a fresh device seeds them
   again as `observed` pins; a device holding a conflicting global `observed`
   pin or same-organization `observed` pin refuses it (conflicting `observed`
   rows in different organizations are both kept); and a device that already
   holds the real `link`/`self` pin skips only conflicting backup `observed`
   rows, while a conflicting backup `link` or `self` row aborts the restore
   ([`anchors_pins.rs`](../../../packages/core/crates/tearleads-client/src/backup/anchors_pins.rs)).
5. Under Devices, remove the old entry of this device. The restore adds a new
   one and leaves the old one there.

The user's other devices stay signed in.

## Where state lives

| Store | Holds | Owned by |
| --- | --- | --- |
| PlanetScale Postgres | Users, organizations, containers, documents, signed policy and access state, update history, and the discovery publication counter and cursor key (`drizzle` schema) | [`terraform/stacks/<tier>/postgres`](../../../terraform/stacks/prod/postgres/README.md) |
| `KeyValueStore` Durable Object | Sessions, login challenges, WebSocket tickets, remembered two-factor devices, short-lived device-pairing rendezvous records, and auth/device rate-limit counters | API Worker |
| `RealtimeHub` Durable Object | Open WebSockets and their interest state | API Worker |
| R2 blob bucket | Encrypted attachment bytes | `terraform/stacks/<tier>/storage` |
| Worker secrets | Document sync cursor HMAC key, `TWO_FACTOR_SECRET_KEY`, and (when transparency logs are enabled) `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` ML-DSA-87/C2SP signing seeds, stored in `.secrets/<tier>/worker.env` | [Deploy](../infrastructure.md#infrastructure-lifecycle) |
| Each device | Its SQLite database: decrypted content, outbox, verified signed state, checkpoints, identity pins, and the security-incident ledger | The user |

Keep an offline backup of `.secrets/<tier>/worker.env`. Losing or rotating
`TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` cannot be repaired in place for an
existing log: clients pin each `logId` to its ML-DSA-87 key fingerprint, so
recovery requires retiring the old log and cutting over to a new `logId`.

No stack in this repository configures a database backup schedule or
retention. Confirm what PlanetScale retains for the tier before relying on a
restore.

## Restoring the database to an earlier point

### What devices do

A restore puts back every row and sequence position the backup held. The
key-value store, blob bucket, and realtime hub keep what they held.

| Lost by the restore | Result | Scenario |
| --- | --- | --- |
| A committed edit | When the writer's device syncs the document again (including after a restart, or automatically during background startup discovery once `drizzle.discovery_cursor_key` is rotated and the restored update count is strictly below the device's synced count), it detects the missing processed cursor (`pullPage.processedCursorMissing`, even if later commits pushed the server's update count past the prior baseline) or update-log regression, durably records `document_sync_progress.reconcile_lost_ops = 1` in the same transaction, compares its locally authored peers (`own_peer_ids` + current peer) against the server's O(peers) committed frontier (`pullPage.committedVersionVector`, carried directly on missing-cursor and `includeCommittedFrontier` pulls without replaying full history or hitting the 64-page pull cap), and automatically relays its missing own-peer operations whose causal dependencies are committed on the server — without requiring a manual edit. The durable marker survives transient frontier-fetch failures, restarts, and interleaved multi-writer dependency chains (`a2 -> b3 -> a4`) until every own-peer op is committed or queued (if replacement commits bring the count back to the exact pre-restore number, opening/syncing the document still detects the missing cursor; databases compacted under a rotated `peer_salt` before SQLite v34 still recover on the next manual edit). If the writer edits directly before pulling, the API refuses with `document_sync_dependency_uncommitted` and the writer relays the lost operations alongside the new edit. When the dropped edit also rotated the document's content-key epoch (such as the first write after a revocation), the writer refreshes its rewound projection, audits the confirmed epoch rewind as a non-blocking `rollback` (`document.content_key_rewind`) incident (whether warm or after a restart via its persisted `content_key_bundle`), re-heals the epoch (`1 -> 2`), and relays the lost operations while container access-manifest checkpoints still prevent writing under any pre-revocation key. Peers that already pulled the dropped epoch-2 edit before the restore verify the writer's authority on the newly signed replacement bundle (`SignedDocumentContentKeyBundle`), refresh to the re-healed epoch-2 key, and converge with zero quarantine or false incidents. While the original writer's device stays offline, fresh installs read the backup's text and any other writer whose device read the lost edit is refused with `document_sync_peer_owned` (`PeerOwnership.tla` forbids extending another user's or sibling device's peer counters or silently cutting seen-committed ops). Once the original writer's device syncs again, collaborators unblock automatically; if the original writer's device is permanently gone, collaborators recover safely by using **Save a copy** to create a fresh document on their own peer. | [`restoreLostWrite`](../../../packages/chaos-monkey/src/scenarios/restoreLostWrite.test.ts), [`restoreLostWriteReconcile`](../../../packages/chaos-monkey/src/scenarios/restoreLostWriteReconcile.test.ts) |
| A revocation | The server grants the revoked reader again. The revoking device records `rollback` incidents and can neither write the folder nor revoke again. Every device that never saw the revocation, including any fresh install, writes to the restored grant, and the revoked reader reads it, with no incident anywhere. A fresh install can revoke again; the original device then records `equivocation` and stays stranded. | [`restoreRevocation`](../../../packages/chaos-monkey/src/scenarios/restoreRevocation.test.ts) |
| The new folder key after a device removal | After a user removes one of their devices, the next edit in a folder they can read gives it a new key. If the restore undoes that, every device that has seen the new key, writer or reader, records `rollback` incidents (`equivocation` once a fresh install has given the folder another key) and can neither write the folder nor get what others write there. Fresh installs can do both. | [`restoreRevocation`](../../../packages/chaos-monkey/src/scenarios/restoreRevocation.test.ts) |
| A group member removal | As for a revocation, and the removing device can no longer load its organization's groups. A fresh install can re-apply the removal (rotating the group's folders and excluding the removed member again); the original removing device then records `equivocation` on group mutations and folder writes and stays stranded. | [`restoreRevocation`](../../../packages/chaos-monkey/src/scenarios/restoreRevocation.test.ts) |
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
| Blob bytes | Attachment rows and bindings survive. Devices that downloaded an attachment keep their local bytes. When a fresh install hits `409 blob_bytes_missing` (or reports an oversized signed-URL `404` via `POST /blobs/:blobId/report-missing`), the API verifies object-store absence, marks `blobs.bytes_missing_at`, touches affected documents/containers, and wakes online subscribers (`attachmentRepair: true`). While only read-only holders are online, the fresh install records `blob_bytes_missing` and skips the broken binding so healthy siblings and text still sync (and read-only holders stay clean without attempting uploads). Once any writable holder holding verified local plaintext matching `slot.content_sha256` is online — or reconnects and sees `hasMissingBlobBytes: true` on incremental container discovery — it automatically re-encrypts under current KEKs, uploads a replacement blob, and rebinds the slot (handling concurrent repair races cleanly), so fresh installs hydrate and clear `blob_bytes_missing` with zero security incidents. | [`blobLoss`](../../../packages/chaos-monkey/src/scenarios/blobLoss.test.ts) |
| Realtime hub | Open WebSockets close (`1012`) and all server-side interest state is wiped. Devices keep syncing by pull while disconnected, and the live sync engine (`WasmSyncRuntime` + `CoLocatedRustSyncEffectRunner`) automatically observes `1012`, backs off across transient `/auth/ws-ticket` failures, mints a fresh ticket, reconnects, re-declares container interest (dropping folders revoked during the outage), and resumes live-hint-driven pulls with no incident. If the key-value store is lost at the same time, the engine's reconnect loop hits `session_refresh_required`, transparently renews its session with device keys, reconnects, and resumes live hints. | [`realtimeHubLoss`](../../../packages/chaos-monkey/src/scenarios/realtimeHubLoss.test.ts) |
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

Rows and objects changed below the API behave this way, as
[`rowTampering`](../../../packages/chaos-monkey/src/scenarios/rowTampering.test.ts)
and
[`ransomwareStorageAndTampering`](../../../packages/chaos-monkey/src/scenarios/ransomwareStorageAndTampering.test.ts)
establish:

| Tampered store or row | Result | Scenario |
| --- | --- | --- |
| A committed update's ciphertext | Devices that already hold the update are unaffected. A fresh install records `invalid_shape` and shows the document empty. Once the row is repaired, it converges without a restart. | [`rowTampering`](../../../packages/chaos-monkey/src/scenarios/rowTampering.test.ts) |
| A stored access manifest's signed state | Devices that already verified the manifest are unaffected. A fresh install records `hash_mismatch` and cannot open the document. Once the row is repaired, it converges without a restart. | [`rowTampering`](../../../packages/chaos-monkey/src/scenarios/rowTampering.test.ts) |
| Overwritten blob objects in R2 (server-side blob ransomware) | Devices that already downloaded the attachment keep their local bytes. A fresh install refuses overwritten bytes while document text keeps syncing: an R2-only overwrite stops at the transfer digest check with no incident, while a coordinated overwrite that also rewrites `blobs.byte_length` and `sha256` over a tampered envelope records `hash_mismatch hydrate_attachment`. Once the original objects (and rows) are restored, the fresh install hydrates without a restart. | [`ransomwareStorageAndTampering`](../../../packages/chaos-monkey/src/scenarios/ransomwareStorageAndTampering.test.ts) |
| A stored principal policy state | The honest API catches the mismatch before serving it (`409 Principal policy failed integrity verification` on the container parent lane), blocking fresh installs from opening the group-shared folder. Once the row is repaired, they converge without a restart. | [`ransomwareStorageAndTampering`](../../../packages/chaos-monkey/src/scenarios/ransomwareStorageAndTampering.test.ts) |
| A stored user device-chain state | A fresh install verifying device-signed edits records `invalid_shape` and refuses the writer's updates. Once the row is repaired, it converges without a restart. | [`ransomwareStorageAndTampering`](../../../packages/chaos-monkey/src/scenarios/ransomwareStorageAndTampering.test.ts) |
| A forged direct grant with discovery publication and a fake ML-KEM key wrap | The honest API ignores unsigned grant projections, omits the folder from the unauthorized member's discovery, refuses direct projection reads with `403`, and fails closed for the folder owner with `409 container_projection_state_invalid`. Even if a compromised API relays the forged listing and wrap directly to the target's client, the SDK refuses writes with `invalid_shape document.sync` and discloses no plaintext. Removing the injected rows restores normal reads without a restart. | [`ransomwareStorageAndTampering`](../../../packages/chaos-monkey/src/scenarios/ransomwareStorageAndTampering.test.ts) |

Putting the original rows and objects back recovers every device without the
restore gaps above, so prefer it to a restore when the damaged rows or blobs
are known and their originals are available, for example from a backup. A
device keeps each incident on its ledger after the repair.

Recovering a compromised tier whose damage is unknown usually means restoring
a backup from before the compromise, which meets every restore gap above, so
treat each revocation made during the compromise window as undone. Rotate the
database logins. Rotating `TWO_FACTOR_SECRET_KEY` disables every enrolled
second factor, so weigh it against what the compromise exposed.

## Ransomware from a compromised device or collaborator

End-to-end encryption prevents a compromised server from reading plaintext,
but an infected device or collaborator holds valid signing and decryption keys
for everything it can reach. Today's fleet behavior under endpoint ransomware:

| Attack | Result | Scenario |
| --- | --- | --- |
| 2FA hostage from a compromised seedless device | **Prevented:** `POST /auth/two-factor/setup` and `POST /auth/two-factor/enable` require an ML-DSA-87 signature from the identity's root signing key (`users.signing_public_key`), rejecting paired device keys and forged proofs with `403 two_factor_root_key_required` before checking authenticator codes or advancing lockouts. A compromised seedless device cannot enroll attacker-controlled two-factor or block cold recovery with the 24-word recovery phrase. When the user already enabled their own two-factor from a seed-backed device, the stolen device cannot disable it or rotate recovery codes, and root recovery with that second factor evicts the stolen device even after it removes honest devices. | [`ransomwareAccountHostage`](../../../packages/chaos-monkey/src/scenarios/ransomwareAccountHostage.test.ts) |
| Authenticated mass purge ("wiper") by a `write` collaborator | **Mitigated:** `POST /documents/{id}/purge` and cryptographic purge-proof verification (`verifyDocumentPurgeEvent`) both require `admin` access on the sole linked container, so a compromised `write` collaborator cannot purge shared documents or issue signed purge proofs. If an admin credential itself purges documents, dirty offline devices keep read-only Recovery copies (`remotely_purged`), and restoring a pre-attack `.tbu` backup onto either a fresh online install or a device holding immutable `document_purge_checkpoints` preserves purged documents read-only in Recovery instead of re-wiping or silently wedging them, while living documents resume syncing normally. | [`ransomwareMassPurge`](../../../packages/chaos-monkey/src/scenarios/ransomwareMassPurge.test.ts) |
| CRDT content encryption ("crypto-locker") and attachment detach | **Recoverable within the 24-hour GC grace period:** text, structured fields, and rows survive in every device's full Loro operation log, and detached bindings whose blobs still survive on the server (in the 24-hour grace period or while referenced elsewhere) remain recoverable to document writers via slot-filtered, keyset-paginated `/documents/{id}/attachments/recoverable` until blob GC prunes them ([attachment retention](../../sync/attachment-retention.md)). After revoking the compromised writer, `documents.verifyHistory` attributes their uploads and `openHistory` plus `restoreContent` restores text, fields, rows, and missing attachments forward — verifying each detached blob through the rotated container KEK keyring and target plaintext SHA-256 and re-uploading it under a fresh DEK wrapped strictly to post-revocation targets. Read-only and revoked users are refused with `403`, and after 24-hour GC pruning only local caches or `.tbu` backups hold detached bytes. | [`ransomwareCryptoLocker`](../../../packages/chaos-monkey/src/scenarios/ransomwareCryptoLocker.test.ts) |

### Responding to an endpoint ransomware attack

1. **Evict first:** revoke the compromised collaborator's folder/group grants
   or remove the infected device from the user's device chain before restoring
   content, so the attacker cannot overwrite or re-purge recovered data. If
   every honest device was removed by a compromised paired device, run cold
   recovery on a clean install with the 24-word recovery phrase (plus the
   user's own second factor if enabled) and evict the infected device.
2. **Restore purged documents from a `.tbu` backup:** restore a pre-attack
   `.tbu` [local backup](../../backup-and-restore.md) onto either a fresh
   install or an existing device. Purged documents detach read-only into
   Recovery (`remotely_purged`) instead of being re-wiped or silently stuck,
   and living documents resume syncing; copy rescued documents into new
   document IDs to share them back to the fleet.
3. **Restore overwritten documents and detached attachments from CRDT history:**
   for documents encrypted in place or stripped of attachments rather than
   purged, inspect `documents.verifyHistory` and `documents.openHistory` to
   identify the stop before the compromised device's edits and apply
   `restoreContent` forward. Within the 24-hour blob GC grace period,
   `restoreContent` also recovers detached attachments from the API (even on a
   fresh install), verifies them against the history stop's SHA-256 digest, and
   re-uploads them with fresh post-revocation DEKs.
4. **After the 24-hour GC grace period:** once dereferenced blobs have been
   pruned, re-attach files from a `.tbu` backup or an offline device that still
   holds local bytes.
