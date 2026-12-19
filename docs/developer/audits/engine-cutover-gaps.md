# What the engine cutover lost

Pull requests #3960 to #4024 replaced the TypeScript client runtime with the
Rust engine. This audit lists the jobs the old runtime did that nothing does
now, the jobs the test harness does in the app's place, and what took over the
rest. It is slice B9 of
[#4105](https://github.com/a2f0/tearleads/issues/4105).

Line numbers are from `15752a743`. Re-check them before acting on any of it.
"Before" is `f55c81e03^`, the last commit before pull request #3960.

**Run** means a temporary scenario showed it, with a control, and was removed
afterwards. **Read** means it comes from the code alone.

## Summary

- A function in the engine does not mean the job is done. Most losses here have
  a working Rust function that only tests call.
- Two losses matter for security: folder listings are believed without a
  signature ([1](#1-folder-listings-are-believed)), and removed devices keep
  their keys ([2](#2-nothing-rotates-keys-after-a-device-removal)).
- Three leave a user stuck: a group member who cannot be removed
  ([3](#3-a-deleted-folder-blocks-group-changes)), an edit that never shows
  ([4](#4-an-edit-listed-before-a-restart-is-never-read)), and a refused move
  that Retry cannot send ([7](#7-a-refused-move-is-never-sent-again)).
- The scenarios stayed green because the harness does some of these jobs itself.
  See [What the harness supplies](#what-the-harness-supplies).

| # | Lost | Evidence | Owner |
| --- | --- | --- | --- |
| 1 | Checking folder listings against the signed head | Run | B12; Team A for the purge, in `fix/purge-placement-check` |
| 2 | Key rotation after a device removal | Run, see the sign-in audit | B7b, `fix/device-removal-rotations` |
| 3 | Changing a group after its folder was deleted | Run | none yet |
| 4 | Remembering a listed edit across a restart | Run | none yet |
| 5 | Catching up while the live connection is down | Run | none yet |
| 6 | Changing an organization from a paired install | Read | Team A, `fix/enrolled-device-org-signer` |
| 7 | Sending a refused move again | Run, folder moves read | B10 |
| 8 | Sending parked writes after two-factor is turned on | Run | B7d |
| 9 | Trying a failed device enrolment again | Read | B7d |
| 10 | Telling the app that billing blocks sync | Read | B11 |
| 11 | Leaving rejected updates out of attribution | Run | B13 |
| 12 | Deleting attachment bytes nothing names | Read | B14 |
| 13 | Smaller ones | Read | see the entry |

Two more are covered by work already under way, and are not described below:

- The organization policy history, by
  [#4125](https://github.com/a2f0/tearleads/pull/4125).
- The engine's default limit of 200 documents, which about ten callers do not
  set, the Notes list among them. Team A is fixing it.

"Rebuild Sync State" was lost too. #4116 restored it.

## Lost

### 1. Folder listings are believed

The server's list of a folder's documents is not signed. Before, the client
treated it as a hint: it fetched the document's signed head before it took a
document out of a folder, and held back a removal it could not prove.

Now the engine applies the list as it is. `apply_document_lane_tombstones`
([`containers_docs.rs:227`](../../../packages/core/crates/tearleads-engine/src/sync/containers_docs.rs))
unlinks every document the page says was removed, and
`reconcile_discovered_item_links` (`:274`) replaces a document's folders with
the ones the page names. The functions that hold back a removal were ported
([`container_reconcile.rs:103`](../../../packages/core/crates/tearleads-client/src/repos/container_reconcile.rs)),
but only tests call them.

In the run, one altered page made a document vanish from its folder, or show up
in a shared one. The device recorded no security incident. Honest listings and
Retry did not put it back. It returned when the document itself synced.

What a dishonest server gains:

- **Deletion: yes.** Read by Team A. `purge_or_unlink_synced_doc`
  ([`delete_container.rs:98`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container.rs))
  decides from the local folder links whether deleting a folder or emptying
  Trash purges a document. A false or stale link can purge it for good.
- **Keys: no.** Read by Team A. No code wraps a key because of a false link.
  Documents are sealed again from their verified head. In the run, the sync
  requests never named the forged folder.
- **Write access:** in the run, a false removal left only a read-only folder,
  and the engine then refused the user's edits. An honest listing did not undo
  it. The other way round, a false link let the user type in a note they may only
  read. The honest server refused that edit, which stays in the queue. The list
  also carries the access level itself, as it did before the cutover, so raising
  it is not new.
- **Unsent edits:** not lost. In the run, a false removal arrived before an edit
  was sent. The note moved to Recovery, the edit stayed queued, and it was sent
  as soon as uploads worked, also after a restart.

[Document links](../client-sdk/document-links.md) and
[orphan recovery](../../sync/orphan-and-container-recovery.md) still promise the
old check.

**Fix:** treat a removal or a changed folder list as a request to read the
document's signed head, and change the links only from that.

### 2. Nothing rotates keys after a device removal

A removed device still holds the keys of every group the user belongs to until
those groups rotate. The personal organization is tried once and shared
organizations never. The sign-in workflow audit
([#4124](https://github.com/a2f0/tearleads/pull/4124)) describes it and the
runs. Pull request #4006 removed the callers.

Starting the rotation again is not enough for shared organizations. With the
caller back in place, the engine's own rotation
([`shared_org_rotation.rs`](../../../packages/core/crates/tearleads-engine/src/admin/shared_org_rotation.rs))
showed four faults:

- **Only a sole signer can rotate.** Run: a second administrator, with everybody's
  identity pinned, fails with `missing_dependency`, and the engine records a
  security incident although the server is honest.
- **A deleted folder stops its group.** Run, see entry 3.
- **A failed read counts as nothing to do.** Run: after one `503` for a member's
  key, nothing was tried again in 61 seconds.
- **About 62 members are the limit.** Read: each member costs one request, and a
  workflow may send 64 (`MAX_REMOTE_WORKFLOW_STEPS`).

**Fix:** under way as B7b, for the personal organization first.

### 3. A deleted folder blocks group changes

Removing a member rewrites every folder the group's signed grants name. If one
of them was deleted, the engine fails the whole change with "Container not
found" (`fetch_verified_projections_batch`,
[`commands_remote_org_remat_plan.rs:107`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_remote_org_remat_plan.rs)).
The member stays in the group and keeps reading. In the run, neither a refresh
nor a restart helped: the organization view no longer lists the folder, but the
signed grants still name it.

The rotation after a device removal is written the same way
([`personal_org_rotation_rekey.rs:57`](../../../packages/core/crates/tearleads-engine/src/admin/personal_org_rotation_rekey.rs)).
In a run, the group had the new key after 1.5 seconds with its folder in place,
and still the old one after 45 seconds with the folder deleted.

Before, the client skipped a folder the server reported as
`container_not_found`, and recorded it. Any later head for that folder was then
refused, so a server could not call a folder gone to keep it on the old group
key and bring it back afterwards. The table is still there
(`principal_grant_retirements`), but only tests ask it
(`is_principal_grant_retired`,
[`org_anchors.rs:102`](../../../packages/core/crates/tearleads-client/src/repos/org_anchors.rs)).

That missing check cannot be used against anyone while the engine fails instead
of skipping. It can once the engine skips.

**Fix:** skip the folder, record it, and refuse its later heads, in one change.
The table's present writer
([`commands_remote_org_groups.rs:356`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_remote_org_groups.rs))
records folders whose grant was revoked. Those still exist, so they must not
feed the check.

### 4. An edit listed before a restart is never read

**Fixed**, for folder names too, which had the same gap. The debt is stored with
the listing's position, asked for again at start, and paid by a completed read
([`listing_reads.rs`](../../../packages/core/crates/tearleads-engine/src/sync/listing_reads.rs)).
The simulator's [`app_restart_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_restart_tests.rs)
closes the app between a listing and its read. The rest describes `3bc45ccf7`.

A folder listing tells the device that a document changed, and the device then
reads the document. The listing's position is saved at once, but only memory
holds the read. If the app closes in between, the next start finds nothing new
in the listing and concludes that the document is up to date
(`is_document_covered_by_listing`,
[`sync_durable_recovery.rs:83`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_durable_recovery.rs)).

In the run, the device showed the old text after the restart. Opening the note
and Retry sent no read. A forced read fetched the new text. Without the restart
the edit arrived by itself.

The table for such reads exists (`document_listing_revalidations`) and the
check above looks in it, but `request_document_listing_revalidations`
([`document_discovery_heads.rs:174`](../../../packages/core/crates/tearleads-client/src/repos/document_discovery_heads.rs))
has no caller outside tests. A user sees an old version, with nothing to say so,
until the document changes again. A dishonest server gains nothing: it can
withhold an edit anyway.

### 5. No catch-up while the live connection is down

Before, a signed-in device without a live connection listed again every 60
seconds. The state machine was ported
([`reconciliation.rs:204`](../../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs)),
but nothing in the engine starts it. The engine lists once after the first
failed connection
([`sync_realtime.rs:71`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_realtime.rs)),
then only tries to connect again.

In the run, every request for a connection ticket was refused. An edit made
elsewhere had not arrived after 95 seconds, and the device had asked only for
more tickets. Refresh fetched it at once. With the connection allowed, the edit
arrived in half a second.

A network that blocks WebSockets is enough to cause this. A dishonest server
gains nothing. [Model and statuses](../../sync/edge-cases/model-and-statuses.md),
[listing coverage](../../sync/document-listing-coverage.md) and
[device-first architecture](../client-sdk/device-first/architecture.md) still
promise the 60 seconds.

**Fix:** drive the ported state machine from the engine's wake-up timer.

### 6. Paired installs cannot change an organization

An install without root keys signs with its device key. The app's runtime says it
has none: `artifactSigner` is always `null`
([`engineRuntimeShell.ts:199`](../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts)).
Screens that look at it also hide their controls, for example
[`deriveOrgManagerState.ts:22`](../../../packages/app/src/mini-apps/org-manager/deriveOrgManagerState.ts).

**Fix:** under way with Team A.

### 7. A refused move is never sent again

When the server refuses a move, the engine parks it. Before, three things put it
back in the queue: access coming back, "Retry sync", and starting the app. Now
only a two-factor refusal is ever woken (`wake_two_factor_denied_intents`,
[`intent_ops.rs:277`](../../../packages/core/crates/tearleads-client/src/repos/intent_ops.rs)).
"Retry sync" ignores which item it was given
([`engineDocumentQueries.ts:309`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentQueries.ts)).

In the run, a document move refused with 403 stayed refused after access came
back and after Retry. Making the move again by hand worked. The document itself
goes back to its old folder, so only the queue entry is wrong. Losing access by
leaving a group is not affected: the server answers 409 and the move stays
queued.

"Retry sync" also no longer resets an edit that stopped after five update id
conflicts (`MAX_PENDING_UPDATE_REKEY_COUNT`,
[`document_push.rs:40`](../../../packages/core/crates/tearleads-engine/src/sync/document_push.rs)).
Only Rebuild Sync State does. That part is read.

**Fix:** B10.

### 8. Turning on two-factor leaves writes parked

An organization can require two-factor. The server then refuses new folders and
moves from a user without it, and the engine parks them. Before, turning
two-factor on sent them. Now `onSessionVerified` does nothing
(`engineRuntimeShell.ts:385`).

In the run, a folder stayed refused after two-factor was turned on, until Retry
or the next sign-in. Document edits are not affected, because their lane retries
by itself. [Local keyring](../client-sdk/local-keyring.md) still promises the
retry.

**Fix:** B7d.

### 9. A failed device enrolment waits for the next sign-in

Before, a failed enrolment was tried again after 5, 15 and 30 seconds and when
the network came back. Now `ensureRootLoginDeviceEnrolled`
([`engineAuthLoginHelpers.ts:324`](../../../packages/client-sdk/src/engine-workflows/auth/engineAuthLoginHelpers.ts))
runs once per sign-in or host renewal and logs a failure. Until then the install
keeps using the root key, is missing from the device list, and cannot read what
is sealed to a later key epoch. A server that refuses the enrolment could refuse
the old retries too.

**Fix:** B7d.

### 10. The app does not hear that billing blocks sync

The billing gate listens to the runtime shell's own API client
(`engineRuntimeShell.ts:111`). Sync now goes through the engine, which sees the
402 and tells nobody. The banner for a lapsed subscription waits for a reload or
a change of organization, and "another organization cannot sync" never shows.

**Fix:** B11.

### 11. Attribution includes rejected updates

A device rejects an update that does not match its signature or its writer.
Before, Document Info, Edit Ranges and History left those out. Now the shell
returns the server's answer as it is
([`engineRuntimeShellFacades.ts:236`](../../../packages/client-sdk/src/client/runtime/engineRuntimeShellFacades.ts)),
and the count of rejected updates is always 0.

In the run, `falseSpanAttribution` failed as soon as the harness stopped
filtering for the app. With an honest server the effect is small: an edit can be
credited to the wrong device of the same user. A dishonest server gains nothing,
because attribution is not signed.
[Attribution](../../attribution-and-loro-updates.md) still promises the filter.

**Fix:** let the engine filter, since it holds the rejected ids
(`list_final_void_update_ids`,
[`verdicts.rs:106`](../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs)),
then remove the harness's copy.

### 12. Attachment bytes stay after their document is gone

Before, a queue and a daily sweep deleted attachment files that no document
named. The queue still has one writer, Rebuild Sync State
([`remote_reset_clear.rs:173`](../../../packages/core/crates/tearleads-engine/src/sync/remote_reset_clear.rs)),
and no reader. The encrypted file stays on the device until log-out when somebody
else purges the document, when a folder is deleted with its documents, when a
duplicate is adopted, and when an attachment is removed. Deleting a document
yourself does remove its files. A dishonest server gains nothing.
[TLP-05](../../protocol-specification/tlp-05-blobs.md) still promises the queue.

**Fix:** drain the queue in the engine, and queue the file wherever rows that
name it are deleted.

### 13. Smaller ones

| Lost | What a user notices | Suggested fix |
| --- | --- | --- |
| The server-events feed. Nothing writes to it since #3970, so Explorer's catch-up on opening never runs and the event count stays 0 | Nothing. The catch-up listed the root folders once, so folders shared while the app was away appeared. The engine does that at start, on the first live connection and after a reconnect. Entry 5 is the exception | Remove the feed and the count later |
| `documents.retryDownload`, which always rejects now. "Refresh" in Explorer's Downloads panel calls it | A file whose download ended without its bytes waits for a reconnect, a restart, or the file's own Retry button | Ask for the attachment sync from the panel |
| The API version and network failures of sync. The engine keeps the version and nothing reads it ([`http.rs:138`](../../../packages/core/crates/tearleads-engine/src/sync/http.rs)) | The System Monitor can show the API version as unknown | Put it in the engine's status |
| Dropping the cached key projection behind Document Info. It hung on the events feed (`engineRuntimeShell.ts:292`) | Document Info can show old access details until the app restarts | Read it from the engine |
| Wiping a database that cannot be decrypted. #3970 removed this on purpose | The open fails and shows an error | Correct [the Sentry runbook](../operations/sentry.md), which still describes the wipe |

## What the harness supplies

The multi-party scenarios run the engine through
[`bob-and-alice/src/harness`](../../../packages/bob-and-alice/src/harness/).
These are the jobs it does that the app does not, or does elsewhere.

| The harness | The app |
| --- | --- |
| Rotates shared organizations and retries the personal rotation ([`engineDeviceOrgFacade.ts:61`](../../../packages/bob-and-alice/src/harness/engineDeviceOrgFacade.ts), [`engineDeviceAuthFacade.ts:74`](../../../packages/bob-and-alice/src/harness/engineDeviceAuthFacade.ts)) | Nothing. Entry 2 |
| Fills in the device's signer ([`engineDeviceSecondaryFacades.ts:167`](../../../packages/bob-and-alice/src/harness/engineDeviceSecondaryFacades.ts)) | Nothing. Entry 6 |
| Installs the credentials again and syncs after two-factor is turned on (`engineDeviceSecondaryFacades.ts:49`) | Nothing. Entry 8 |
| Leaves rejected updates out of attribution ([`engineDeviceAttribution.ts:33`](../../../packages/bob-and-alice/src/harness/engineDeviceAttribution.ts)) | Nothing. Entry 11 |
| Installs the credentials again after a login, a new organization or a recovery (`engineDeviceAuthFacade.ts:52`) | [`useEngineLiveSync.ts:175`](../../../packages/app/src/providers/engine/useEngineLiveSync.ts) does |
| Renews expired sessions ([`engineDeviceSdk.ts:108`](../../../packages/bob-and-alice/src/harness/engineDeviceSdk.ts)) | [`useEngineSessionRenewal.ts:18`](../../../packages/app/src/providers/crypto/useEngineSessionRenewal.ts) does |
| Tells the engine about the network | `useEngineLiveSync.ts` does |
| Reads the organization again after each change ([`world.ts:17`](../../../packages/bob-and-alice/src/harness/world.ts)) | The same call exists, and Org Manager makes it |
| Forces a read when it opens a document ([`documentReads.ts`](../../../packages/bob-and-alice/src/harness/documentReads.ts)) | Asks only if the engine thinks it is needed, which hides entry 4 from the scenarios |
| Evicts the document projection after a change ([`engineDeviceDataFacade.ts:63`](../../../packages/bob-and-alice/src/harness/engineDeviceDataFacade.ts)) | Nothing. Entry 13 |
| Records lane errors ([`engineDeviceHost.ts:267`](../../../packages/bob-and-alice/src/harness/engineDeviceHost.ts)) | The sync status and System Monitor show them |

The app's own test helpers mostly watch. Two change what is tested:
[`engineContainerShareWorkflowTestHarness.ts`](../../../packages/app/test/helpers/engineContainerShareWorkflowTestHarness.ts)
fills in the device's signer, which hides entry 6, and
[`DualPaneProvider.backgroundAttachmentHydration.test.tsx`](../../../packages/app/src/shell/pane/tests/DualPaneProvider.backgroundAttachmentHydration.test.tsx)
asks for the attachment upload on the device that seeds the test.

## What was deleted and what does the job now

These were checked and are covered.

| Deleted | Does the job now |
| --- | --- |
| Starting, stopping and re-arming sync; sessions, credentials, network and host changes | `useEngineLiveSync.ts` |
| Realtime connection, back-off and resync; access, membership, shared folder and organization hints | The engine's realtime module, with [`sync_runtime_events.rs:170`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_runtime_events.rs) |
| Per-lane watchdogs and retries | Lane back-off from 2 to 60 seconds ([`coordinator_lanes.rs:17`](../../../packages/core/crates/tearleads-engine/src/sync/coordinator_lanes.rs)) and a 30-second request limit ([`coLocatedRustSyncHttp.ts:5`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncHttp.ts)) |
| Waking folder creates at start | [`sync_step_setup.rs`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_step_setup.rs) |
| Trying refused document edits again | The document lane |
| Resuming uploads and fetching missing files | [`upload_stage.rs:76`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload_stage.rs) and `sync_durable_recovery.rs` |
| Refreshing the user's own device keys | [`step_self_keys.rs`](../../../packages/core/crates/tearleads-engine/src/sync/step_self_keys.rs) |
| Session renewal and the remembered two-factor token | `useEngineSessionRenewal.ts` and the engine's login |
| Pausing an organization, leaving it, and recovering a purged one | [`useOrganizationSyncChoices.ts`](../../../packages/app/src/mini-apps/shared-with-me/hooks/useOrganizationSyncChoices.ts), [`usePurgedOrganizationRecovery.ts`](../../../packages/app/src/mini-apps/org-manager/hooks/usePurgedOrganizationRecovery.ts) |
| Finishing an interrupted group or organization change | [`usePendingPolicyMutation.ts`](../../../packages/app/src/mini-apps/org-manager/groups/usePendingPolicyMutation.ts) |
| Names of groups | [`engineGroupNameHydration.ts`](../../../packages/client-sdk/src/engine-workflows/org/engineGroupNameHydration.ts), in part with #4125 |
| The security incident ledger | The engine writes it and the app reads it |
| Building the search and calendar indexes | [`engineDocumentIndexes.ts`](../../../packages/app/src/providers/engine/engineDocumentIndexes.ts) |
| Asking for persistent storage | [`appRuntimeLifecycleBootstrap.ts:80`](../../../packages/app/src/providers/engine/appRuntimeLifecycleBootstrap.ts) |
| Opening the database again after a failure | [`useEnsureDatabaseForIdentity.ts`](../../../packages/app/src/providers/crypto/useEnsureDatabaseForIdentity.ts) |
| Releasing the database when the page hides, and warning before it closes | [`rustEngineDatabaseBridge.ts:21`](../../../packages/app/src/providers/db/rustEngineDatabaseBridge.ts) |
| Request metrics | [`useEngineHttpMetricsBridge.ts`](../../../packages/app/src/providers/engine/useEngineHttpMetricsBridge.ts) |

## Not settled

- **Folders with leftover metadata.** A sweep asked the server again for folders
  that only left metadata behind. The Rust functions have no caller
  ([`dormant_metadata.rs:153`](../../../packages/core/crates/tearleads-client/src/repos/dormant_metadata.rs)),
  and `orphan-and-container-recovery.md` still promises the sweep. Listing the
  folder normally clears the mark, so a user may never notice.
- **Other ported functions without a caller.** `reclaim_principal_history_nodes`,
  `list_org_kek_level_headers`, `delete_matching_org_resume_resets` and
  `write_loro_window` are used only by tests. Nobody has checked yet whether the
  old client needed what they do.
- **Incidents from Document Info.** Those found while the page loads a document's
  details go to a list in memory that the app does not show.
- **Harness files not read line by line:** `forgeOutgoingUpdate.ts`,
  `forgeOutgoingUpdateCrypto.ts`, `versionVectors.ts` and `accessModel.ts`.
