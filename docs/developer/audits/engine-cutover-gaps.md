# What the engine cutover lost

Pull requests #3960 to #4024 replaced the TypeScript client runtime with the
Rust engine. This audit lists the jobs the old runtime did that nothing does
now, the jobs the test harness does in the app's place, and what took over the
rest. It is slice B9 of
[#4105](https://github.com/a2f0/tearleads/issues/4105).

Line numbers are from `5eb6eb47f`. Re-check them before acting on any of it.
"Before" is `f55c81e03^`, the last commit before pull request #3960.

**Run** means a temporary scenario showed it, with a control, and was removed
afterwards. **Read** means it comes from the code alone.

## Summary

- A function in the engine does not mean the job is done. Most losses here have
  a working Rust function that only tests call.
- Six losses matter for security. Folder listings are believed without a
  signature ([1](#1-folder-listings-are-believed)), also about which folder is
  Trash ([14](#14-the-listing-says-which-folder-is-trash)). With the same
  listings a dishonest server could put a folder back into an organization it left
  ([17](engine-uncalled-functions.md#an-organization-that-a-folder-left-can-list-it-again)),
  or bring back a folder the user lost (18), both fixed since.
  Removed devices keep their keys
  ([2](#2-nothing-rotates-keys-after-a-device-removal)). Nobody checks who
  signed a leave request ([16](#16-leave-requests-are-not-checked)).
- One deletes a note for good, with an honest server and two devices: "Empty
  Trash" on a device that has not heard that the note's folder left Trash
  ([1](#1-folder-listings-are-believed)).
- Three leave a user stuck: a group member who cannot be removed
  ([3](#3-a-deleted-folder-blocks-group-changes), fixed since), an edit that
  never shows
  ([4](#4-an-edit-listed-before-a-restart-is-never-read), fixed since), and a
  refused move that Retry cannot send
  ([7](#7-a-refused-move-is-never-sent-again)).
- The scenarios stayed green because the harness does some of these jobs itself.
  See [What the harness supplies](#what-the-harness-supplies).
- [Engine functions that nothing calls](engine-uncalled-functions.md) goes
  through the rest of the engine's unused functions.

| # | Lost | Evidence | Owner |
| --- | --- | --- | --- |
| 1 | Checking folder listings against the signed head | Run | Fixed by B12; Team A for the purge, in `fix/purge-placement-check` |
| 2 | Key rotation after a device removal | Run, see the sign-in audit | Fixed by B7b, [#4134](https://github.com/a2f0/tearleads/pull/4134) for the personal organization; shared ones by a daily look |
| 3 | Changing a group after its folder was deleted | Run | Fixed by Team A, `fix/deleted-folders-on-folder-keys` |
| 4 | Remembering a listed edit, or a folder's name, across a restart | Run, folder names read | Fixed by B15, [#4129](https://github.com/a2f0/tearleads/pull/4129) |
| 5 | Catching up while the live connection is down | Run | Team A (B16) |
| 6 | Changing an organization from a paired install | Read | Team A, `fix/enrolled-device-org-signer` |
| 7 | Sending a refused move again | Run, folder moves read | B10 |
| 8 | Sending parked writes after two-factor is turned on | Run | Fixed by B7d |
| 9 | Trying a failed device enrolment again | Run | Fixed by B7d |
| 10 | Telling the app that billing blocks sync | Run | Fixed by B11 |
| 11 | Leaving rejected updates out of attribution | Run | Fixed by B13 |
| 12 | Deleting attachment bytes nothing names | Run | Fixed by B14, with [limits](../../sync/orphan-and-container-recovery.md#attachment-files-that-nothing-uses) |
| 13 | Smaller ones | Read | see the entry, and [three more](engine-uncalled-functions.md#found-while-commands-were-removed) |
| 14 | Checking a listed folder's role and name | Run | Fixed by B17, except for a false role stored before it |
| 15 | Checking a listed folder's access level | Read | Fixed: verified from signed paths in [`container_path_access.rs`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/container_path_access.rs) and [`container_roles.rs`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/container_roles.rs) |
| 16 | Checking a leave request | Run for an old request, read for a made-up one | B18 |
| 17 | [Refusing a folder in an organization it left](engine-uncalled-functions.md#an-organization-that-a-folder-left-can-list-it-again) | Run | Fixed: such a row is dropped |
| 18 | Checking a folder that comes back | Read | Fixed: [its signed state decides](../../sync/orphan-and-container-recovery.md#container-tombstone-recovery-and-observation-generation-fences) |
| 19 | [Isolating a document that crashes the app](engine-uncalled-functions.md#a-document-that-crashes-the-app-is-opened-again-and-again) | Read | Partially fixed: wired in [`document_loro_isolation.rs`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_isolation.rs) under `IsolateOnly`; hosts still need clean-exit markers for `CountVisibleDeaths` |
| 20 | Restoring a store subscription | Read | Fixed by B19 |

Three more are covered by work already under way, and are not described below:

- The organization policy history, by
  [#4125](https://github.com/a2f0/tearleads/pull/4125).
- The engine's default limit of 200 documents, which about ten callers do not
  set, the Notes list among them. Team A is fixing it.
- The Organization view says "The organization profile hasn't synced yet" on
  every device except the one that created the organization. Team A's
  `fix/list-all-documents` covers it.

"Rebuild Sync State" was lost too. #4116 restored it.

## Lost

### 1. Folder listings are believed

The server's list of a folder's documents is not signed. Before, the client
treated it as a hint: it fetched the document's signed head before it took a
document out of a folder, and held back a removal it could not prove.

After the cutover the engine applied the list as it was. One function unlinked
every document the page said was removed, and another replaced a document's
folders with the ones the page named. The functions that hold back a removal had
been ported, but only tests called them.

In the run, one altered page made a document vanish from its folder, or show up
in a shared one. The device recorded no security incident. Honest listings and
Retry did not put it back. It returned when the document itself synced.

What a dishonest server gains:

- **Deletion: yes.** Run. `purge_or_unlink_synced_doc`
  ([`delete_container.rs:79`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/delete_container.rs))
  decides from the local folder links whether deleting a folder or emptying
  Trash purges a document. In the run, a listing named Trash as the parent of a
  folder that was never there, and "Empty Trash" purged the folder's note on the
  server for good. **An honest server is enough:** one device moved a folder out
  of Trash, a second had not heard of it and emptied Trash, and the note was
  gone. The server refused to delete the folder itself (409), after the note.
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

**Fixed:** a removal or a changed folder list is a request to read the document's
signed head, and only that changes the links and the access level
([document links](../client-sdk/document-links.md#what-a-folder-listing-can-change),
[`held_placements.rs`](../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements.rs)).
A false removal can still hide a document in a folder until its head is read, and
put it in Recovery if no other folder shows it. The access level of the folder
itself still comes from an unsigned listing (row 15).

### 2. Nothing rotates keys after a device removal

A removed device still holds the keys of every group the user belongs to until
those groups rotate. The personal organization is tried once and shared
organizations never. The sign-in workflow audit
([#4124](https://github.com/a2f0/tearleads/pull/4124)) describes it and the
runs. Pull request #4006 removed the callers.

Starting the rotation again is not enough for shared organizations. With the
caller back in place, the engine's own rotation
([`shared_org_rotation.rs`](../../../packages/core/crates/tearleads-engine/src/admin/shared_org_rotation.rs))
showed five faults:

- **Only a sole signer could rotate.** Fixed: a second administrator with pinned
  identities no longer fails with `missing_dependency`.
- **A deleted folder stops its group.** Run, fixed since, see entry 3.
- **A failed read counted as nothing to do.** Fixed: a `503` on a member's key
  is now retried.
- **About 62 members were the limit.** Fixed: a look spans several workflows
  rather than hitting the 64-step cap (`MAX_REMOTE_WORKFLOW_STEPS`).
- **A member this install never verified stops it.** Fixed for shared
  organizations, which ask the signed member list (`roster_vouching.rs`);
  personal ones still stop (`personal_org_rotation_trust.rs`).

**Fix:** done, apart from the deleted folder; see
[when it runs](../client-sdk/runtime-behavior.md#key-rotation-after-a-removed-device).

### 3. A deleted folder blocks group changes

Removing a member rewrites every folder the group's signed grants name. If one
of them was deleted, the engine fails the whole change with "Container not
found" (`fetch_verified_projections_batch`,
[`commands_remote_org_remat_plan.rs:107`](../../../packages/core/crates/tearleads-runtime/src/org/groups/commands_remote_org_remat_plan.rs)).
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

**Fixed:** the engine skips a folder if the server shows who deleted it, and
tells the user which. It does not look the folder up in that table, whose writer
records revoked grants of folders that still exist. It compares keys instead: a
folder whose key is older than its group's gets a new one before a device writes
to it, and the device records a security incident
([`stale_levels.rs`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/stale_levels.rs)).
What a dishonest server can still do is in
[Security boundaries](../../security-guarantees/boundaries.md#deleting-a-folder-takes-an-admins-signature).

### 4. An edit listed before a restart is never read

**Fixed**, for folder names too, which had the same gap. The debt is stored with
the listing's position, asked for again at start, and paid by a completed read
([`listing_reads.rs`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/listing_reads.rs)).
The simulator's [`app_restart_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_restart_tests.rs)
closes the app between a listing and its read. The rest describes `3bc45ccf7`.

A folder listing tells the device that a document changed, and the device then
reads the document. The listing's position was saved at once, but only memory
held the read. If the app closed in between, the next start found nothing new in
the listing and took the document for up to date.

In the run, the device showed the old text after the restart, with nothing to
say so, until the document changed again. Opening the note and Retry sent no
read. A forced read fetched the new text.

### 5. No catch-up while the live connection is down

Before, a signed-in device without a live connection listed again every 60
seconds. The state machine was ported
([`reconciliation.rs:204`](../../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs)),
but nothing in the engine starts it. The engine lists once after the first
failed connection
([`sync_realtime.rs:71`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_realtime.rs)),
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

**Fixed** since: the page names the device, and the engine signs with its key
([how](../user-device-pairing.md#changing-organizations-and-shares)). The
harness and the app's test helpers no longer fill in a signer.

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
[`document_push.rs:40`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs)).
Only the recovery of a purged organization does. That part is read.

**Fix:** B10.

### 8. Turning on two-factor leaves writes parked

**Fixed** (B7d): [`enableEngineTwoFactor`](../../../packages/client-sdk/src/engine-workflows/auth/engineTwoFactorWorkflow.ts)
dispatches `syncNow` (`resetBackoff: true`) to wake parked `two_factor_required`
writes and clear lane backoff; the harness workaround is removed.

Before (`5eb6eb47f`), `onSessionVerified` did nothing, so folders parked under
two-factor enforcement stayed refused until Retry or the next sign-in.

### 9. A failed device enrolment waits for the next sign-in

**Fixed** (B7d, and in the engine itself since): the engine
[repeats an enrollment](../client-sdk/runtime-behavior.md) that failed for a
passing reason, without retrying removed devices or permanent refusals
([`enrollment_retry.rs`](../../../packages/core/crates/tearleads-runtime/src/auth/enrollment_retry.rs)).

Before (`5eb6eb47f`), `ensureRootLoginDeviceEnrolled` ran once per sign-in or
renewal and logged a failure.

### 10. The app does not hear that billing blocks sync

**Fixed** (B11): the engine's HTTP runner reads the organization out of a 402,
and out of a refused item in a batched pull
([`coLocatedRustPaymentRequired.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustPaymentRequired.ts)).
The leader tab passes it on to the other tabs, `EngineClient.onPaymentRequired`
reports it, and
[`BillingProvider`](../../../packages/app/src/providers/billing/BillingProvider.tsx)
gives it to the billing gate. The
[`billingBlocksSync`](../../../packages/bob-and-alice/src/scenarios/billingBlocksSync.test.ts)
scenario runs it against the real API.

The engine tries a refused write again by itself, at most a minute apart.
`BillingProvider` cuts that wait short when an organization can sync again, once
per lapse, so a server that keeps refusing cannot make the two answer each other
without a pause.

Still open, as before the cutover: a block on an organization that is not the
active one stays until the user switches to it or reloads.

Before (`5eb6eb47f`), the gate listened only to the runtime shell's own API
client. The banner for a lapsed subscription waited for a reload or a change of
organization, and "another organization cannot sync" never showed.

### 11. Attribution includes rejected updates

**Fixed** (B13, superseded by #4643): `EngineQueryService/ListDocumentFinalVoidUpdateIds`
([`proto_queries.rs`](../../../packages/core/crates/tearleads-runtime/src/queries/proto_queries.rs))
reads final void verdicts via `list_final_void_update_ids`
([`verdicts.rs:108`](../../../packages/core/crates/tearleads-client/src/repos/verdicts.rs)),
and #4643 replaced HTTP `/attribution` filtering with the local SQLite
`document_verified_attribution` ledger served directly by
[`proto_documents_attribution.rs`](../../../packages/core/crates/tearleads-runtime/src/documents/proto_documents_attribution.rs)
and [`documentInfoLocal.ts`](../../../packages/app/src/stores/explorer/documentInfoLocal.ts).

Before (`5eb6eb47f`), the shell returned the server's attribution unfiltered and
reported `voidUpdateCount: 0`.

### 12. Attachment bytes stay after their document is gone

**Fixed** (B14): the engine deletes queued files while it is idle
([`sync_unused_files.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_unused_files.rs)).
Queued are a document's downloaded files when sync deletes its local copy, and a
new file until an edit attaches it. A replaced, removed or given-up file can be
the only copy that a document's history can restore, so it stays, with
[some others](../../sync/orphan-and-container-recovery.md#attachment-files-that-nothing-uses).

Before (`5eb6eb47f`), nothing read the queue. The encrypted file stayed until
log-out when somebody else purged the document, when a folder was deleted with
its documents, and when a duplicate was adopted.

### 13. Smaller ones

| Lost | What a user notices | Suggested fix |
| --- | --- | --- |
| The server-events feed. Nothing writes to it since #3970, so Explorer's catch-up on opening never runs and the event count stays 0 | Nothing. The catch-up listed the root folders once, so folders shared while the app was away appeared. The engine does that at start, on the first live connection and after a reconnect. Entry 5 is the exception | Remove the feed and the count later |
| `documents.retryDownload`, which always rejects now. "Refresh" in Explorer's Downloads panel calls it | A file whose download ended without its bytes waits for a reconnect, a restart, or the file's own Retry button | **Fixed.** [`ExplorerDownloadsPanel.tsx`](../../../packages/app/src/mini-apps/explorer/detail/transfers/ExplorerDownloadsPanel.tsx) dispatches `syncRequestAttachmentSync` directly to the engine, and the retired `documents.retryDownload` stub was removed |
| The API version and network failures of sync. The engine keeps the version and nothing reads it ([`http.rs:138`](../../../packages/core/crates/tearleads-engine/src/sync/transport/http.rs)) | The System Monitor can show the API version as unknown | Put it in the engine's status |
| Dropping the cached key projection behind Document Info. It hung on the events feed (`engineRuntimeShell.ts:292`) | Document Info can show old access details until the app restarts | **Fixed.** Document Get Info reads verified manifest, path, key, and attachment details directly from the engine via `readDocumentAccess` ([`document_access.rs`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_access.rs)) |
| The names of custom groups while offline. They were kept in memory only | After a restart without a network, the group was called "Group name unavailable" | **Fixed.** Sync reads and stores them ([`sync_group_names.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_group_names.rs)) |
| Linking a stored file to its imported document. The app writes the bytes first and attaches them in a second step ([`engineDocumentStoreOps.ts:68`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentStoreOps.ts)), and nothing records in between which document they belong to. The document itself, which used to stay unsent, now goes out after two minutes ([`held_births.rs`](../../../packages/core/crates/tearleads-engine/src/editing/held_births.rs)) | If the app closes between the two steps, the document arrives without its file, and nothing says so. The user's own file is untouched and can be imported again. The next session deletes the stored bytes (entry 12) | Record the document and the key before the bytes are written, and say in the document that it has no file |
| Signing the folders below a moved, rekeyed or unshared folder again, so that they cite its new head. [The list](engine-uncalled-functions.md#folders-below-a-changed-folder-are-not-signed-again) has each place | Nothing. A dishonest server can show the older evidence beside those folders for longer | **Fixed.** Move, revoke, and synchronous/resumable ancestor rekeys recite locally pinned descendants best-effort ([`workflows_recite_pinned.rs`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_recite_pinned.rs), [`step_repair_recite.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/repair/step_repair_recite.rs)) |
| Wiping a database that cannot be decrypted. #3970 removed this on purpose | The open fails and shows an error | Correct [the Sentry runbook](../operations/sentry.md), which still describes the wipe |

### 14. The listing says which folder is Trash

**Fixed.** A listed role or name counts only if the folder's signed head has it
([`container_roles.rs`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/container_roles.rs)).
A false role stored before the fix stays until the folder is next verified; B17's
second part covers that. The rest describes `3bc45ccf7`.

A folder's signed head names its parent, its role (Trash, Contacts and so on)
and the document that holds its name. Before, the client checked a listed folder
against that head. The engine stores what the listing says
(`build_hydrated_container_record`,
[`containers_types.rs:353`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_types.rs)),
and looks a role up by the stored value alone (`find_existing_system_container`,
[`container_mutations.rs:184`](../../../packages/core/crates/tearleads-engine/src/editing/container_mutations.rs)).

What a dishonest server gains, without any security incident on the device:

- **It can read what a user deletes.** Run: the listing named a folder shared
  with Bob as Trash. Alice deleted a private note, the note went to that folder,
  and Bob read it. The server needs one person who can open the shared folder.
- **It can have notes deleted for good.** Run: the listing named an ordinary
  folder as Trash. "Empty Trash" purged its note on the server.
- **It can read a new contact.** Run: the same with Contacts. Alice added a
  contact, and Bob opened it.
- **It can choose a folder's name, with the help of a writer.** Run: Bob may
  write in Alice's folder and put a folder name into a note there, with a
  modified client. The server named that note as the folder's name document, and
  Alice saw Bob's name. Bob could also rename the folder openly.
- **It can take a name away.** Run: a wrong name document in the listing alone
  left the folder without a name, and no error.

The server alone cannot show the name of *another* folder: the event that
creates a folder names one document for good. A writer of the folder could move
that document elsewhere in the middle of a sync, and the engine did not check it
again. It does now, before it reads or writes a name.

### 15. The listing sets a folder's access level

The listing also says whether the user may read, write or administer a folder.
Previously the engine stored that level as it came
([`containers_wire.rs:324`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_wire.rs));
a level too low made a folder read-only and one too high advertised writes the
API refused.

**Fixed:** verified container paths compute the caller's effective access via
[`container_path_effective_levels`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/container_path_access.rs)
and persist it on `container_signed_places`; unsigned listings and root sweeps
cannot downgrade or inflate verified access and owe a signed-head read on
discrepancy ([`container_roles.rs`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/container_roles.rs)).

### 16. Leave requests are not checked

A member can ask to leave an organization. The request is signed and goes
through the server.
[Organization memberships](../../principals/organization-memberships.md)
promises that an administrator sees it only if the member signed it, and only
for the current membership.

Before, the client checked both for every request before it showed one
(`leaveRequestVerification.ts`, in `workflows/organizations/memberships`). The
check was ported
(`verify_organization_leave_request`,
[`org_leave.rs:177`](../../../packages/core/crates/tearleads-engine/src/admin/org_leave.rs)),
and only tests call it. The engine stores what the server sends
([`org_read_model_parse.rs:146`](../../../packages/core/crates/tearleads-engine/src/admin/org_read_model_parse.rs)),
and the app shows it
([`UserDetailView.tsx:200`](../../../packages/app/src/mini-apps/org-manager/directory/UserDetailView.tsx)).

**Run:** Bob asked to leave, was removed, and was added again. The server then
served his old request to a fresh install of Alice, and Alice saw it as open. No
incident was recorded. By reading, a request that nobody signed is shown as
well. That was not run. An administrator could remove a member who never asked,
or who has come back since.

`leaveRequestMembership.test.ts` covers the old request and passes, but only
because its altered directory never reaches the client. The directory comes with
the answer to Alice's own group change, where
`apply_committed_read_model_delta`
([`org_read_model_apply.rs:24`](../../../packages/core/crates/tearleads-engine/src/admin/org_read_model_apply.rs))
stores it. The scenario alters only the later reads, and those carry none.

**Fix:** check the signature and the membership where a directory user is shown,
as the old client did, so that both ways a directory arrives are covered. B18.

### 20. A store subscription cannot be restored

A user who bought a subscription in the App Store or Play Store and starts over
with a new identity can move it to a new organization. Both steps threw in
[`engineShellSession.ts`](../../../packages/client-sdk/src/client/session/engineShellSession.ts),
while Billing still offered the button
([`useRestoreOrganizationWiring.ts`](../../../packages/app/src/mini-apps/org-manager/billing/useRestoreOrganizationWiring.ts)).
The store does not sell the product twice, so the user paid and got nothing.
Moving a subscription to a purged organization's replacement was not affected.
PR #3975 put the two stubs in.

**Fixed** since: [`prepareStoreRestoreOrganization`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgProvision.ts)
provisions the destination with `nativeSubscriptionRestore: true` and keeps the
attempt until claim and activation succeed; [`completeStoreRestoreOrganization`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgProvision.ts)
then forgets it, and the throwing stubs were removed. The
[list](engine-uncalled-functions.md#session-methods-that-throw) has every other
method that throws.

## What the harness supplies

The multi-party scenarios run the engine through
[`bob-and-alice/src/harness`](../../../packages/bob-and-alice/src/harness/).
These are the jobs it does that the app does not, or does elsewhere.

| The harness | The app |
| --- | --- |
| Fills in the device's signer ([`engineDeviceSecondaryFacades.ts:167`](../../../packages/bob-and-alice/src/harness/engineDeviceSecondaryFacades.ts)) | Nothing. Entry 6 |
| Installs the credentials again and syncs after two-factor is turned on (`engineDeviceSecondaryFacades.ts:49`) | Removed in B7d; [`enableEngineTwoFactor`](../../../packages/client-sdk/src/engine-workflows/auth/engineTwoFactorWorkflow.ts) wakes parked writes directly |
| Leaves rejected updates out of attribution (`engineDeviceAttribution.ts:37`) | Removed in B13 / superseded by #4643: Rust pull/push settlement writes only verified spans to SQLite (`document_verified_attribution`) served by [`proto_documents_attribution.rs`](../../../packages/core/crates/tearleads-runtime/src/documents/proto_documents_attribution.rs) |
| Installs the credentials again after a login, a new organization or a recovery (`engineDeviceAuthFacade.ts:52`) | [`useEngineLiveSync.ts:175`](../../../packages/app/src/providers/engine/useEngineLiveSync.ts) does |
| Renews expired sessions ([`engineDeviceSdk.ts:108`](../../../packages/bob-and-alice/src/harness/engineDeviceSdk.ts)) | [`useEngineSessionRenewal.ts:18`](../../../packages/app/src/providers/crypto/useEngineSessionRenewal.ts) does |
| Tells the engine about the network | `useEngineLiveSync.ts` does |
| Reads the organization again after each change ([`world.ts:17`](../../../packages/bob-and-alice/src/harness/world.ts)) | The same call exists, and Org Manager makes it |
| Forces a read when it opens a document ([`documentReads.ts`](../../../packages/bob-and-alice/src/harness/documentReads.ts)) | Asks only if the engine thinks it is needed. This hid entry 4, fixed since |
| Evicts the document projection after a change ([`engineDeviceDataFacade.ts`](../../../packages/bob-and-alice/src/harness/engineDeviceDataFacade.ts)) | Removed for Document Info, which now reads fresh verified state from the engine via `readDocumentAccess` |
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
| Realtime connection, back-off and resync; access, membership, shared folder and organization hints | The engine's realtime module, with [`sync_runtime_events.rs:170`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs) |
| Per-lane watchdogs and retries | Lane back-off from 2 to 60 seconds ([`coordinator_lanes.rs:17`](../../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs)) and a 30-second request limit ([`coLocatedRustSyncHttp.ts:5`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncHttp.ts)) |
| Waking folder creates at start | [`sync_step_setup.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_step_setup.rs) |
| Trying refused document edits again | The document lane |
| Resuming uploads and fetching missing files | [`upload_stage.rs:76`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/upload_stage.rs) and `sync_durable_recovery.rs` |
| Refreshing the user's own device keys | [`step_self_keys.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_self_keys.rs) |
| Session renewal and the remembered two-factor token | `useEngineSessionRenewal.ts` and the engine's login |
| Pausing an organization, leaving it, and recovering a purged one | [`useOrganizationSyncChoices.ts`](../../../packages/app/src/mini-apps/shared-with-me/hooks/useOrganizationSyncChoices.ts), [`usePurgedOrganizationRecovery.ts`](../../../packages/app/src/mini-apps/org-manager/hooks/usePurgedOrganizationRecovery.ts) |
| Finishing an interrupted group or organization change | [`usePendingPolicyMutation.ts`](../../../packages/app/src/mini-apps/org-manager/groups/usePendingPolicyMutation.ts) |
| Names of groups | [`sync_group_names.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_group_names.rs), which [`engineGroupNames.ts`](../../../packages/client-sdk/src/engine-workflows/org/engineGroupNames.ts) asks |
| The security incident ledger | The engine writes it and the app reads it |
| Building the search and calendar indexes | [`engineDocumentIndexes.ts`](../../../packages/app/src/providers/engine/engineDocumentIndexes.ts) |
| Asking for persistent storage | [`appRuntimeLifecycleBootstrap.ts:80`](../../../packages/app/src/providers/engine/appRuntimeLifecycleBootstrap.ts) |
| Opening the database again after a failure | [`useEnsureDatabaseForIdentity.ts`](../../../packages/app/src/providers/crypto/useEnsureDatabaseForIdentity.ts) |
| Releasing the database when the page hides, and warning before it closes | [`rustEngineDatabaseBridge.ts:21`](../../../packages/app/src/providers/db/rustEngineDatabaseBridge.ts) |
| Request metrics | [`useEngineHttpMetricsBridge.ts`](../../../packages/app/src/providers/engine/useEngineHttpMetricsBridge.ts) |

## Not settled

- **Harness files not read line by line:** `forgeOutgoingUpdate.ts`,
  `forgeOutgoingUpdateCrypto.ts`, `versionVectors.ts` and `accessModel.ts`.

The three previously unsettled repository groups are now
[settled and removed](engine-uncalled-functions.md#settled-and-removed).
