# Bob and Alice coverage map

What each test file in
[`packages/bob-and-alice`](../../../packages/bob-and-alice/) establishes,
which part of that only the real API can show, and what another suite already
covers. It is task B1 of
[#4105](https://github.com/a2f0/tearleads/issues/4105), read from the code at
`cdba601a7`. Nothing was run or measured for it.

Seconds are sums of test cases from
[`test-timings.json`](../../../packages/bob-and-alice/test-timings.json), without
hooks. Four files run at a time, so they are not elapsed time.

## Summary

| Verdict | Files | Seconds |
| --- | --- | --- |
| `keep` | 30 | 556.8 |
| `speed up` | 5 | 291.6 |
| `needs sim feature` | 1 | 7.6 |
| `retire` | 1 | 0.2 |
| `after Phase 4` | 36 | 848.0 |
| Total | 73 | 1,704.2 |

- Almost nothing can be retired: the one `retire` row saves 0.2 seconds.
- Half of the time waits for Phase 4 of
  [#4060](https://github.com/a2f0/tearleads/issues/4060), which moves the
  remaining TypeScript organization, sign-in, and container signing workflows
  into `tearleads-engine`.
- Both cuts in the `speed up` rows that were worth making are done: a shared API
  for every file, and `shareAfterGroupShare`. What is left is in the
  [shared costs](#leads-for-speeding-up-scenarios).

There are 108 test files: 101 scenarios, 6 harness tests, and
[`bobAndAlice.test.ts`](../../../packages/bob-and-alice/src/bobAndAlice.test.ts).
The timings table has 61. Newer ones say `not timed` and are not
counted.

## How the verdicts were given

- `keep`: what the file asserts is the API's answer, or the file tests the
  harness. `duplicateQueuedEdit` is the exception: it only lacks a simulator
  test.
- `speed up`: the file stays, but a cost specific to it could go without
  losing an assertion.
- `retire`: named tests assert everything the file does.
- `needs sim feature`: the simulator could show it if it gained the named
  feature.
- `after Phase 4`: mostly device behavior around groups, sharing, revocation,
  key rotation, or folder moves. These files stay whole until then.

The last rule is applied strictly. A file that shares a folder only as setup is
still never `retire` or `needs sim feature`. Rows where sharing is only setup
say so, because they are the first to look at again. `speed up` can still apply
to a file about sharing, such as `shareAfterGroupShare`: only setup or
repetition goes, and every assertion stays.

The simulator checks no access and no signatures, so a server refusal is never
counted as covered by it. Its other limits are in
[where the simulator differs from the API](../../sync/rust-sync-engine-and-simulator.md#where-the-simulator-differs-from-the-api).

### Covering tests

The tables below name these tests. "Sim" is `tearleads-sim`, and "live" is a
test against the real API, run by `bun run test:rust-live-api` in CI.

| Suite | File | Tests cited |
| --- | --- | --- |
| Sim | [`app_scenario_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_scenario_tests.rs) | `an_offline_queue_drains_on_reconnect`, `a_restart_reads_only_what_changed` |
| Sim | [`app_slice_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_slice_tests.rs) | `every_slice_shows_what_synced` |
| Sim | [`convergence_tests.rs`](../../../packages/core/crates/tearleads-sim/src/convergence_tests.rs) | `update_id_conflict_rekey_and_peer_refusal_rebase_converge`, `attachment_upload_stale_stage_reuse_hydration_and_detach` |
| Sim | [`adversarial_tests.rs`](../../../packages/core/crates/tearleads-sim/src/adversarial_tests.rs) | `rejects_spoofed_auth_user_and_enforces_fail_closed_org_pauses`, `terminal_purge_irreversibility_blocks_dishonest_relist` |
| Sim server | [`server_lane_tests.rs`](../../../packages/core/crates/tearleads-sim/src/server_lane_tests.rs) | `a_hint_reaches_peers_that_cover_the_folder`, `a_revoked_folder_hints_nobody`, `a_retried_upload_is_accepted_once` |
| Live | [`conformance_live_api.rs`](../../../packages/core/crates/tearleads-native/tests/conformance_live_api.rs) | `live_api_black_box_c_abi_auth_ws_org_and_sync` |
| Live | [`live_api_parity.rs`](../../../packages/core/crates/tearleads-host/tests/live_api_parity.rs) | `live_api_01_auth_device_chain_key_recovery_and_realtime_ws`, `live_api_02_containers_create_share_move_and_rekey`, `live_api_03_multi_device_crdt_sync_conflict_recovery_and_realtime_invalidation`, `live_api_04_encrypted_attachment_v2_round_trip`, `live_api_05_document_purge_proof_verification`, `live_api_06_principal_policy_sync_and_org_read_model_v6`, `live_api_07_catchup_propagates_access_below_root` |
| Live | [`live_api_cli.rs`](../../../packages/core/crates/tearleads-cli/tests/live_api_cli.rs) | `live_api_cli_end_to_end_register_sync_transfer_backup_seed_verify_and_refusals` |
| Live | [`cli_live_seed_persistence_tests.rs`](../../../packages/core/crates/tearleads-cli/src/cli_live_seed_persistence_tests.rs) | `live_api_cli_persistent_seed_roster_rerun_zero_member_signins_and_moved_folder_skip` |
| Live | [`cli_live_keepass_auth_tests.rs`](../../../packages/core/crates/tearleads-cli/src/cli_live_keepass_auth_tests.rs) | `live_api_cli_keepass_roundtrip_identities_switch_storage_clear_and_logout` |
| Live | [`protoLiveApiConformance.test.ts`](../../../packages/core/src/protoLiveApiConformance.test.ts) | `drives login, one-shot secret claim, realtime WS, devices, org read model, and logout over generated TS clients` |

The sim server tests check the simulator's own server, so they say nothing about
the API. `conformance_live_api.rs` is one test with one user: it signs in, opens
the realtime socket, lists devices and the organization, and signs out.
`protoLiveApiConformance.test.ts` does the same through the generated TypeScript
clients. Neither covers a file here. The three `live_api_cli_*` tests drive the
`tearleads` command. They register, switch accounts and sign out, seed a group
with a member and an attachment, move a seeded folder, share read-only, and
round-trip backups and KeePass files. One, the CLI persistent seed, creates a
folder signed by an enrolled device. None takes access away. The tables shorten
the `live_api_0*` names to their number.

Unit tests of the engine were not counted. Some sit close to these scenarios,
such as `sync_document_voids_tests.rs`, `executor_doc_adopt_tests.rs`, and
`tests_create_adoption_recovery.rs`. They were found by name and not read, so
check them before adding a simulator test for the same thing.

## Keep

### Harness tests

| File | Seconds | Establishes | Only the real API shows | Covered elsewhere |
| --- | --- | --- | --- | --- |
| [`accessModel`](../../../packages/bob-and-alice/src/harness/accessModel.test.ts) | 0.0 | The access oracle: strongest grant on any ancestor, moves, history for late readers, edits only for writers. | Nothing. | No. The scenarios rely on it. |
| [`versionVectors`](../../../packages/bob-and-alice/src/harness/versionVectors.test.ts) | 0.0 | Version-vector counters, merges, and spans used to forge updates. | Nothing. | No. |
| [`transport`](../../../packages/bob-and-alice/src/harness/transport.test.ts) | 0.1 | The device proxy: forwarding, rewriting, cancelling, overrides, gate timeouts. | Nothing. | No. |
| [`apiServer`](../../../packages/bob-and-alice/src/harness/apiServer.test.ts) | 3.2 | The harness API server and its opt-in profiling. | That the server boots and serves. | No. |
| [`engineDeviceStorage`](../../../packages/bob-and-alice/src/harness/engineDeviceStorage.test.ts) | 2.3 | Both engine hosts keep an encrypted database across a restart, fail without the library, and sweep stale vaults. | Nothing. | No. |

### Scenarios whose answer comes from the API

| File | Seconds | Establishes | Only the real API shows | Nearest test, and what it leaves out |
| --- | --- | --- | --- | --- |
| [`billingPurgeRecovery`](../../../packages/bob-and-alice/src/scenarios/billingPurgeRecovery.test.ts) | 44.6 | After a scheduled billing purge, stale and fresh owner devices agree on the same replacement IDs, and members invited again sync live. | The purge, the billing refusal, fresh shares, hints. | None. |
| [`billingBlocksSync`](../../../packages/bob-and-alice/src/scenarios/billingBlocksSync.test.ts) | not timed | A write refused for payment names its organization, and goes out once billing is active. | The `402`. | SDK `engineClientPaymentRequired`, with a made-up `402`. |
| [`concurrentShareAndRevoke`](../../../packages/bob-and-alice/src/scenarios/concurrentShareAndRevoke.test.ts) | 38.3 | A share racing a revoke, in both orders, is refused once, retries, and keeps both changes. | The `409` from a real race. | None. The simulator has no race. |
| [`documentPurge`](../../../packages/bob-and-alice/src/scenarios/documentPurge.test.ts) | 37.7 | A signed purge removes a clean copy and keeps a copy with offline edits read-only. A bare `404` removes nothing. A lost purge response finishes after a restart. A second folder link survives. | The purge and its proof. | Live 05 and sim `terminal_purge_irreversibility_blocks_dishonest_relist`. Left out: the edited copy, the bare `404`, the lost response, the second link. |
| [`concurrentGroupShareAndRevoke`](../../../packages/bob-and-alice/src/scenarios/concurrentGroupShareAndRevoke.test.ts) | 36.8 | The same race with a group's policy commit. | The `409` from a real race. | None. |
| [`deviceSignIn`](../../../packages/bob-and-alice/src/scenarios/deviceSignIn.test.ts) | 33.6 | Each device has its own session and signs its own writes. An enrolled device shares, edits, rotates, and revokes. A removed one cannot sign in. | Sign-in, its refusal, accepted device signatures. | Live 01 signs in. The CLI persistent seed creates one folder signed by an enrolled device. Left out: sharing, editing, rotating, and revoking from that device, removal. |
| [`attachmentAccess`](../../../packages/bob-and-alice/src/scenarios/attachmentAccess.test.ts) | 33.1 | Attachment bytes, history, secrecy after a revoke, removal, and a bind that races an edit. | The `409 attachment_document_changed` from a real race, the device signature. | Live 04 and sim `attachment_upload_stale_stage_reuse_hydration_and_detach`, where the refusals are injected. Left out: revocation, the race, the signature. |
| [`deviceRemovalKeyIsolation`](../../../packages/bob-and-alice/src/scenarios/deviceRemovalKeyIsolation.test.ts) | 28.5 | After a removal, folders, Admins, and direct shares wrap to the new key only. A surviving device rotates groups the remover could not. | Ended sessions, refused sign-in, stored key wraps. | None. |
| [`deviceRemovalDirectShare`](../../../packages/bob-and-alice/src/scenarios/deviceRemovalDirectShare.test.ts) | not timed | A removed key opens new documents. | Key wraps. | None. |
| [`realtimeHints`](../../../packages/bob-and-alice/src/scenarios/realtimeHints.test.ts) | 27.0 | Acknowledgements name only readable folders. Hints stop after a move or revoke. Ending a session closes the socket. | All of it. | Live 03 sees a share hint and a document hint. Left out: which folders are acknowledged, hints that stop, the closed socket. Sim `a_hint_reaches_peers_that_cover_the_folder` and `a_revoked_folder_hints_nobody` test the simulator's server. |
| [`devicePairing`](../../../packages/bob-and-alice/src/scenarios/devicePairing.test.ts) | 25.5 | Pairing without the recovery phrase, a third device paired by the second, removal, and recovery by phrase. | The pairing routes. | None. |
| [`crossBoundaryMultiLink`](../../../packages/bob-and-alice/src/scenarios/crossBoundaryMultiLink.test.ts) | 25.4 | A member who sees one of two linked folders gets only public data about the other, and can still heal keys and attach. | The redaction. | None. |
| [`concurrentFirstWriters`](../../../packages/bob-and-alice/src/scenarios/concurrentFirstWriters.test.ts) | 24.8 | Two writers race the first key repair after a revoke. Both edits survive and the removed reader sees neither. | The `409` from a real race. | None. |
| [`deviceRevocationLifecycle`](../../../packages/bob-and-alice/src/scenarios/deviceRevocationLifecycle.test.ts) | 24.4 | A removed phone's old edit stays readable, later shares wrap to the new key, self-removal ends the session, and the phrase recovers the account. | Sessions and recovery sign-in. | Live 01. Left out: removal, recovery. |
| [`offlineRevocation`](../../../packages/bob-and-alice/src/scenarios/offlineRevocation.test.ts) | 21.9 | An offline queue survives a restart, publishes nothing after a revoke, and drains after a new grant. | The `403`. | Sim `an_offline_queue_drains_on_reconnect`. Left out: the refusal, the new grant. |
| [`organizationSyncPause`](../../../packages/bob-and-alice/src/scenarios/organizationSyncPause.test.ts) | 20.7 | A pause reaches the user's other device, leaves the personal organization syncing, and drains on resume. | The stored setting. | Sim `rejects_spoofed_auth_user_and_enforces_fail_closed_org_pauses`. Left out: the stored setting, the other device, the second organization. |
| [`peerOwnershipRebase`](../../../packages/bob-and-alice/src/scenarios/peerOwnershipRebase.test.ts) | 19.5 | When another user has taken a writer's peer, the writer moves its edits to a new one and each edit appears once. | The `409 document_sync_peer_owned`. | Sim `update_id_conflict_rekey_and_peer_refusal_rebase_converge`, where the refusal is injected. Left out: recognizing the owner, the declared spans. |
| [`twoFactorEnforcement`](../../../packages/bob-and-alice/src/scenarios/twoFactorEnforcement.test.ts) | 16.2 | Enforcement holds queued edits. Setup releases them. A fresh install needs a second factor or a recovery code. | All the refusals. | None. |
| [`falseSpanAttribution`](../../../packages/bob-and-alice/src/scenarios/falseSpanAttribution.test.ts) | 15.5 | A false claim on another user's peer is refused, and history credits nobody for the user's own. One of two scenarios on the WASM host. | The refusal and the attribution. | None. |
| [`failingFirstPage`](../../../packages/bob-and-alice/src/scenarios/failingFirstPage.test.ts) | 14.9 | A write whose first pull page fails is committed once, stays queued, and settles by content. | The `409 document_sync_update_id_conflict` for a resend. | Live 03 and sim `update_id_conflict_rekey_and_peer_refusal_rebase_converge`. Left out: the failing page, settling by content. |
| [`deviceSignedPolicy`](../../../packages/bob-and-alice/src/scenarios/deviceSignedPolicy.test.ts) | 12.0 | Group, leave, removal, and organization policies are signed by the device. | Accepting those signatures. | Live 06. Left out: the signer, leaving, removal. |
| [`createRetryForeignCollision`](../../../packages/bob-and-alice/src/scenarios/createRetryForeignCollision.test.ts) | 12.0 | A create that collides with someone else's document is parked, and the next create still syncs. | The `409 document_manifest_already_exists`. | None. |
| [`falseSpanAttachment`](../../../packages/bob-and-alice/src/scenarios/falseSpanAttachment.test.ts) | 11.4 | A reader that voided a false update can attach and remove a file. | The version check that accepts both. | None. |
| [`systemSlotRace`](../../../packages/bob-and-alice/src/scenarios/systemSlotRace.test.ts) | 10.9 | Two installs create the same system folder. One wins and the other folds into it. | The unique slot and its `409`. | None. |
| [`falseTrashListing`](../../../packages/bob-and-alice/src/scenarios/falseTrashListing.test.ts) | not timed | A server that lists a document or a folder in Trash cannot have it purged. An ordinary folder is not made the Trash by a listing, and one that an older version stored as the Trash cannot be emptied. A replayed older head is refused. | The API's refusal of a purge signed for an older head. | The engine's `tests_remote_purge_placement.rs`. Left out there: the API and the SDK. |
| [`trashPurgePlacement`](../../../packages/bob-and-alice/src/scenarios/trashPurgePlacement.test.ts) | not timed | "Empty Trash" keeps a document that another device has taken out of Trash, and purges the rest. | The signed heads that the second device reads. | The same engine tests. |
| [`listedFolderRole`](../../../packages/bob-and-alice/src/scenarios/listedFolderRole.test.ts) | not timed | A listing that calls a shared folder Trash or Contacts is not believed, the account's own folder keeps its role, and a new install makes no second one while the proof is missing. | Signed folders made by real installs. | The engine-wasm tests in `tests_listed_roles.rs`. Left out: the API's listings. |
| [`listedFolderName`](../../../packages/bob-and-alice/src/scenarios/listedFolderName.test.ts) | not timed | A folder never shows the name in another folder's document. It gets its own once the server is honest, and a rename still arrives. | Two authors' signed documents. | The engine tests in `container_roles_tests.rs`. Left out: the rename. |
| [`listedFolderNote`](../../../packages/bob-and-alice/src/scenarios/listedFolderNote.test.ts) | not timed | A note that a member wrote in a shared folder never becomes that folder's name, even if the server names it as the folder's metadata document. | Two authors' signed documents and the note's real content. | The engine tests in `container_roles_tests.rs`. Left out: a note as the document. |
| [`listedFolderRename`](../../../packages/bob-and-alice/src/scenarios/listedFolderRename.test.ts) | not timed | A folder's new name is never sent to a shared note that the server names as the folder's metadata document. The rename reaches the folder's own document instead. | Two authors' signed documents, and which document each request is for. | The engine tests in `container_role_rename_tests.rs`. Left out: the API, and the new name on the folder's other device. |
| [`storedFolderRole`](../../../packages/bob-and-alice/src/scenarios/storedFolderRole.test.ts) | not timed | An install that stored a false Trash or Contacts role before roles were checked sends nothing there: a queued delete is undone, a new contact moves to the real folder. | Folder heads and memberships signed by real installs, and an account that can try to read the result. | The engine tests in `refuted_roles_tests.rs`. Left out: the API and Bob. |
| [`interruptedImport`](../../../packages/bob-and-alice/src/scenarios/interruptedImport.test.ts) | not timed | An import that the app's end cut short is sent two minutes later with the text typed since, an import that takes longer sends its file afterwards, one that fails sends its document at once, and an ordinary one still sends both together. On the WASM host, because it moves the clock. | The second device's copy and its file. | The engine tests in `editing_held_births_tests.rs` and `tests_held_births.rs`. Left out of the scenario: a killed process, which the second file covers. |
| [`typingOverRemoteEdits`](../../../packages/bob-and-alice/src/scenarios/typingOverRemoteEdits.test.ts) | not timed | A phone that sends the whole note with every key press keeps the words a laptop adds meanwhile, at the other end and at the same place. Both end with the same text. | The order of real pulls and edits. | SDK `engineDocumentOvertaken` and engine `editing_session_base_version_tests`, with one edit at a time. Left out: the second device, the pace. |
| [`oversizedCreate`](../../../packages/bob-and-alice/src/scenarios/oversizedCreate.test.ts) | 9.9 | A first write over the size limit stays queued with its reason, and the harness does not count it as created. | Little. Half of it tests the harness. | None. |
| [`duplicateQueuedEdit`](../../../packages/bob-and-alice/src/scenarios/duplicateQueuedEdit.test.ts) | 6.7 | Two quick edits and a restart leave two queued updates, even when a sync pass races the second. One user, no sharing. | Nothing. | Sim `an_offline_queue_drains_on_reconnect` is close to the control case. Left out: the racing pass. This needs a simulator test, not a feature. |
| [`organizationCreationRetry`](../../../packages/bob-and-alice/src/scenarios/organizationCreationRetry.test.ts) | 0.0 | A create whose response was lost is found and adopted, in the same run or after a restart. Its work is in `beforeAll`, so its real time is not in the table. | The commit and the replayed receipt. | None. |

## Speed up

Each file repeats setup, or used to repeat a race. "Establishes" is only a
summary here: every assertion in these files has to stay, whether the table names
it or not. The seconds are from before any of the changes. The repeated worlds
[stay on purpose](#leads-for-speeding-up-scenarios).

| File | Seconds | Establishes | Only the real API shows | Nearest test, and what it leaves out | What to cut |
| --- | --- | --- | --- | --- | --- |
| [`rosterVouchedShare`](../../../packages/bob-and-alice/src/scenarios/rosterVouchedShare.test.ts) | 87.6 | A fresh install shares a folder, at each access level, with someone known only through the roster, and adds them to a group. Both still work after the user who vouched for them has left, and neither stores direct trust. A device whose own trust chain has no anchor for them refuses both, even for an organization admin, until it verifies one link. | Accepting the grants. | Live 06 lists a member. Left out: everything about trust. | Nothing more. It builds the same four-user chain three times, which stays. |
| [`createRetryAfterFolderChange`](../../../packages/bob-and-alice/src/scenarios/createRetryAfterFolderChange.test.ts) | 60.5 | A lost create is retried after its folder moved, after a member was revoked (without disclosing the queued edit), after its document left the author's reach (it waits, then settles), or after the device moved the document, which keeps a link a peer added. Four more cases lose no create: a document moved while its create is in flight settles in the new folder without a duplicate row, a refused move returns to the server's placement after a skipped listing, cancelling one does not link the old folder again, and cancelling a Keep+Unlink move keeps the peer's link. | Refusals, the committed create. | None. | Nothing more. Ten cases keep a world each. |
| [`shareAfterGroupShare`](../../../packages/bob-and-alice/src/scenarios/shareAfterGroupShare.test.ts) | 57.1 | A user share right after a group share above it lands, also when another device changes a folder above it while the share is on its way. | Refusing the share that cites the old head, and accepting it on the newer one. | None. | Done; the seconds are from before. It used to repeat a race on six chains and hope to meet it. A request held at the proxy now forces the order once. |
| [`createRetryAfterPeerChange`](../../../packages/bob-and-alice/src/scenarios/createRetryAfterPeerChange.test.ts) | 45.7 | A lost create adopts the committed document: unchanged, moved, edited, in Trash, or linked twice. With a background reconciler, it is placed without another listing. | The committed create. | None. | Nothing more. Eight cases keep a world each. |
| [`containerCreateRetryAfterPeerDelete`](../../../packages/bob-and-alice/src/scenarios/containerCreateRetryAfterPeerDelete.test.ts) | 40.7 | A lost folder create is retried, before or after discovery, once another device has moved or purged the folder, also when this device moved it offline. A purged folder that this device renamed offline is kept for recovery. A refused adoption stays pending and then settles. One user. | The committed create, the `409` for an ID that is taken. One case injects its `403` and `409`. | None. | Nothing more. Ten cases keep a world each. |

## Needs a simulator feature

| File | Seconds | Establishes | Only the real API shows | Nearest test, and what it leaves out | Feature |
| --- | --- | --- | --- | --- | --- |
| [`downloadHistory`](../../../packages/bob-and-alice/src/scenarios/downloadHistory.test.ts) | 7.6 | A fresh install lists the folder and document it downloaded. The install that wrote them lists neither. | Nothing. | Sim `every_slice_shows_what_synced` only checks that no download is pending. Left out: the completed list. | Create routes, so a simulated device can be the author. |

## Retire

| File | Seconds | Establishes | Only the real API shows | Covered by |
| --- | --- | --- | --- | --- |
| [`bobAndAlice`](../../../packages/bob-and-alice/src/bobAndAlice.test.ts) | 0.2 | A signed message survives encryption to one reader, a flipped byte is rejected, and a signature fails on another message. It calls `@tearleads/crypto` only. | Nothing. | The tests below. |

No single test matches the whole file. Each assertion has its own:

- Encrypt and decrypt for one reader: `single recipient can decrypt` in
  [`encryptForRecipients.test.ts`](../../../packages/crypto/src/encapsulation/encryptForRecipients.test.ts).
- Sign and verify: `sign and verify round-trip` in
  [`sign.test.ts`](../../../packages/crypto/src/signing/sign.test.ts).
- A flipped ciphertext byte:
  `a tampered payload or payload key rejects with an OperationError` in
  [`decryptAsRecipient.refusals.test.ts`](../../../packages/crypto/src/encapsulation/decryptAsRecipient.refusals.test.ts).
- A signature on another message: `verify returns false with tampered message`
  in [`verify.test.ts`](../../../packages/crypto/src/signing/verify.test.ts).
- Two users have different keys:
  `generateKemSeedAndKeyPair produces unique keys each invocation` and
  `generateSigningSeedAndKeyPair produces unique keys each invocation` in the
  two `generateKeyPair.test.ts` files beside them.
- Keys are not empty: the ML-DSA-87 and ML-KEM-1024 vector tests in
  [`client.test.ts`](../../../packages/core/src/client.test.ts) check exact
  lengths.
- The signature travels as hex: `hex helpers round-trip byte arrays` in
  [`hex.test.ts`](../../../packages/crypto/src/primitives/hex.test.ts).

## After Phase 4

| File | Seconds | Establishes | Only the real API shows | Nearest test, and what it leaves out |
| --- | --- | --- | --- | --- |
| [`groupShrinkCarry`](../../../packages/bob-and-alice/src/scenarios/groupShrinkCarry.test.ts) | 109.3 | Removing a group member rotates the levels above a deeper grant in the same commit, with exact epochs. | Accepting the combined commit. | Live 02 carries one folder in a plain rekey that removes nobody. Left out: the member removal, groups, two levels, the repair below. |
| [`manyRotations`](../../../packages/bob-and-alice/src/scenarios/manyRotations.test.ts) | 84.4 | Eight rounds of adding and removing a member rotate the folder sixteen times and leak nothing. | Rekeying each granted folder. | None. |
| [`heldPathRehydration`](../../../packages/bob-and-alice/src/scenarios/heldPathRehydration.test.ts) | 60.5 | Writers holding an old path refetch, repair, and write after three rotations. | Refusing the old path, which no assertion checks directly. | None. |
| [`groupRevoke`](../../../packages/bob-and-alice/src/scenarios/groupRevoke.test.ts) | 59.9 | Unsharing from a group rotates the level between, and a second grant keeps its reach. | Accepting the commit. | None. |
| [`writeAccessRecovery`](../../../packages/bob-and-alice/src/scenarios/writeAccessRecovery.test.ts) | 59.7 | A lost and restored write level is stored, refuses edits meanwhile, and lets the same database write again. | The refused edit. | Live 07 changes a user's level. Left out: groups, the refusal, empty text. |
| [`nestedTree`](../../../packages/bob-and-alice/src/scenarios/nestedTree.test.ts) | 58.3 | A revoke rotates exactly two levels, the grantee repairs the rest, and a move ends a group's access. | Access after the move. | Live 02 rekeys and moves folders but revokes nobody. Live 07 revokes a direct grant whose reader keeps access through the outer folder. Left out: losing access, the exact levels, the repair, group access. |
| [`rotationHistory`](../../../packages/bob-and-alice/src/scenarios/rotationHistory.test.ts) | 52.3 | A shrink, a revoke, and a move each rotate keys, and a newcomer reads the old text. | Serving old epochs. | Live 02 keeps an old key. Left out: content keys, the newcomer, the first write. |
| [`multiLinkDocument`](../../../packages/bob-and-alice/src/scenarios/multiLinkDocument.test.ts) | 38.6 | Access to a document in two folders follows each link. | The refused edit. | None. |
| [`healFromBehind`](../../../packages/bob-and-alice/src/scenarios/healFromBehind.test.ts) | 32.8 | A writer, or a rename, that comes after a revoke heals the old key bundle. | Accepting the healed bundle. | None. |
| [`groupPaths`](../../../packages/bob-and-alice/src/scenarios/groupPaths.test.ts) | 31.4 | Access lasts while any group grants it. | Access per group. | None. |
| [`deviceFirstCatchUp`](../../../packages/bob-and-alice/src/scenarios/deviceFirstCatchUp.test.ts) | 31.0 | A settled reload syncs no note, and an edit syncs only that note. A boot cut short still owes its listing. Sharing is setup. | Little. | Sim `a_restart_reads_only_what_changed`, `an_owed_listing_is_sent_once_and_before_the_acknowledgement`, and `a_settled_restart_lists_nothing_before_it_is_acknowledged`. Left out: a listing that fails with `503`, a peer's new note found without an acknowledgement, another user's folder. |
| [`sharedGroupAutoRotation`](../../../packages/bob-and-alice/src/scenarios/sharedGroupAutoRotation.test.ts) | 30.4 | After a member removes a phone, an admin's install rotates the groups a day later by itself, and the old key stops working. | The phone's refused sign-in. | None. |
| [`overlappingGrants`](../../../packages/bob-and-alice/src/scenarios/overlappingGrants.test.ts) | 30.1 | A direct grant outlives a group's, and an open editor becomes writable. | The refused edits. | Live 07 overlaps two direct grants, one on the folder above. Left out: a group's grant, the refused edits, the open editor. |
| [`documentDekKeyring`](../../../packages/bob-and-alice/src/scenarios/documentDekKeyring.test.ts) | 29.2 | A new device opens three key epochs without asking for the key log, and recovers from a damaged keyring. | The key log. | None. |
| [`allVoidUnlink`](../../../packages/bob-and-alice/src/scenarios/allVoidUnlink.test.ts) | 18.5 | A reader that voided every update can still unlink the document. | Accepting the unlink. | None. |
| [`retryAfterRestart`](../../../packages/bob-and-alice/src/scenarios/retryAfterRestart.test.ts) | 15.9 | A committed edit whose response was lost is sent again with the same IDs and appears once. Sharing is setup. | Accepting the resend. | Sim `an_edit_whose_answer_was_lost_is_stored_once`. Left out: the restart. The phone there goes offline and back. |
| [`leaveRequestMembership`](../../../packages/bob-and-alice/src/scenarios/leaveRequestMembership.test.ts) | 15.8 | A leave request outlives another member's removal. A replayed, unsigned or wrongly signed one is not shown, and one that an outage kept unchecked is checked again. | The request's storage. | None. |
| [`containerMoveReplay`](../../../packages/bob-and-alice/src/scenarios/containerMoveReplay.test.ts) | 15.2 | A folder move whose response was lost settles without a second move or rotation. | The committed move. | Live 02 moves a folder once. Left out: the lost response. |
| [`falseSpanMetadata`](../../../packages/bob-and-alice/src/scenarios/falseSpanMetadata.test.ts) | 14.5 | A false rename is voided and reported once, and later listings owe nothing. Sharing is setup. | Storing the false update. | None. |
| [`falseSpanMetadataRotation`](../../../packages/bob-and-alice/src/scenarios/falseSpanMetadataRotation.test.ts) | 14.2 | A folder with a voided rename still heals its keys after a revoke. | Accepting the rotation. | None. |
| [`falseSpanUnlink`](../../../packages/bob-and-alice/src/scenarios/falseSpanUnlink.test.ts) | 13.4 | A reader that voided an update can unlink, and a fresh install reads both epochs. | Accepting the unlink. | None. |
| [`falseSpanUpdate`](../../../packages/bob-and-alice/src/scenarios/falseSpanUpdate.test.ts) | 12.4 | Each reader voids a false update once and keeps syncing. Sharing is setup. | Storing the false update. | None. |
| [`firstMemberAdd`](../../../packages/bob-and-alice/src/scenarios/firstMemberAdd.test.ts) | 10.8 | Adding a member sends no profile create and no profile read. | No `409` from provisioning. | None. |
| [`adminsGroupRevoke`](../../../packages/bob-and-alice/src/scenarios/adminsGroupRevoke.test.ts) | 9.4 | Revoking an extra Admins grant rotates Admins and succeeds, and a refused revoke retires nothing. The test injects that refusal. | Accepting the combined commit. | None. |
| [`staleDirectory`](../../../packages/bob-and-alice/src/scenarios/staleDirectory.test.ts) | not timed | A device with an old directory shares with the group as it is now, and removes a member from a group without knowing that they are now an admin. | Accepting the commits. | None. |
| [`createRetryOnNewDevice`](../../../packages/bob-and-alice/src/scenarios/createRetryOnNewDevice.test.ts) | not timed | A group member's new device makes a note or a folder in a folder shared with the group and loses the answer. The retry adopts what the API holds, with nothing read on that device before. | The committed create and the group's grant on the folder. | None. |
| [`deviceRemovalRotationRetry`](../../../packages/bob-and-alice/src/scenarios/deviceRemovalRotationRetry.test.ts) | not timed | An install whose rotation failed after it removed a device finishes it after a restart, also without root keys, and after a reload. If it stays closed, a paired install does it at its next sign-in. Later starts look once, with two reads. A removal whose answer is lost, or whose app closes first, is followed up, and one that never arrived can be repeated. | Accepting the late commit, and a removal that the server took unheard. | The unit tests of the trigger, which use a fake engine. |
| [`deviceSignedOrganizationChanges`](../../../packages/bob-and-alice/src/scenarios/deviceSignedOrganizationChanges.test.ts) | not timed | A recovered install holds no root key on the page, changes its organization and a group with its device key, and does so again after a restart. | Accepting the device's signature on both. | None. |
| [`falseTrashListing`](../../../packages/bob-and-alice/src/scenarios/falseTrashListing.test.ts) | not timed | A server that lists a document or a folder in Trash, or an ordinary folder as the Trash, cannot have it purged. A head older than the verified one is refused before anything is signed. | Little. The lies are rewritten answers. | None. |
| [`foreignDocumentListing`](../../../packages/bob-and-alice/src/scenarios/foreignDocumentListing.test.ts) | not timed | A server lists somebody else's document under the id of a note whose create it withheld. The note's text never leaves as that document, and a saved copy syncs under an id of its own. | The two creates. The listing is a rewritten answer. | None. |
| [`movedNotePlace`](../../../packages/bob-and-alice/src/scenarios/movedNotePlace.test.ts) | not timed | A moved note is shown where its user put it while the move waits, after a move made offline, and in its signed folder after the move was refused for good. The test injects both refusals. | Little. The refusals never reach the API. | None. |
| [`organizationProfileDevices`](../../../packages/bob-and-alice/src/scenarios/organizationProfileDevices.test.ts) | not timed | Every device of an organization opens the one profile and creates no second one. | The directory's document ID and the listing. | None. |
| [`refusedFolderMove`](../../../packages/bob-and-alice/src/scenarios/refusedFolderMove.test.ts) | not timed | Recovery lists refused folder moves, and a refused folder move lands once the access is back and is tried once per launch until then. | The refused move. | None. |
| [`sharedOrgKeyLook`](../../../packages/bob-and-alice/src/scenarios/sharedOrgKeyLook.test.ts) | not timed | An administrator who did not found the organization rotates it for a member they never verified, after the first read failed with `503`. A second start on the same day reads no member's keys. | Accepting a rotation that another administrator signed. | `admin_shared_org_rotation_tests.rs` and `engineKeyRotationShared.test.ts`, each with a fake on the other side. |
| [`sharedRotationManyFolders`](../../../packages/bob-and-alice/src/scenarios/sharedRotationManyFolders.test.ts) | not timed | Five outdated groups with 20 folders each and `Members` are rotated one per run, and no run takes as long as the page waits. It prints each run's time and requests. | Accepting a commit with 20 folders. | `admin_shared_org_rotation_tests.rs` has two groups and no folders. |
| [`trashPurgePlacement`](../../../packages/bob-and-alice/src/scenarios/trashPurgePlacement.test.ts) | not timed | Emptying Trash purges what is still in it and keeps what another device took out meanwhile, with folders, unsent edits, and a purge done elsewhere first. | The purge, its proof, and the refused unlink. | Live 05 purges one document. Left out: every race. |
| [`deletedFolderRemoval`](../../../packages/bob-and-alice/src/scenarios/deletedFolderRemoval.test.ts) | not timed | A group with a deleted folder takes a member, gets another folder, and loses a member. The folder is named once, also after a restart. | Accepting a commit without the deleted folder. | None. |
| [`deletedFolderRotation`](../../../packages/bob-and-alice/src/scenarios/deletedFolderRotation.test.ts) | not timed | After a lost phone is removed, the groups of its user get new keys although one of their folders was deleted. | Accepting a commit without the deleted folder. | None. |
| [`hiddenFolderKey`](../../../packages/bob-and-alice/src/scenarios/hiddenFolderKey.test.ts) | not timed | A folder that the server hid while a member was removed gets a new key before anything is written to it or it is shared. The test hides its row. | Accepting the late key. | None. |
| [`hiddenFolderSharing`](../../../packages/bob-and-alice/src/scenarios/hiddenFolderSharing.test.ts) | not timed | A folder that the server hid while a member was removed gets one new key before it is given to another group, also after a refusal, a restart, and from two devices at once. A moved one gets one more before the move. The test hides its row. | Accepting the late key, the shares, and the moves. | None. |
| [`listingAfterKeyRenewal`](../../../packages/bob-and-alice/src/scenarios/listingAfterKeyRenewal.test.ts) | not timed | After a removal renewed a note's key, a restart still reads what a peer wrote meanwhile, once, and follows a move after three renewals. | The listing under an unchanged manifest. | None. |
| [`adminWritesAfterFounderLeft`](../../../packages/bob-and-alice/src/scenarios/adminWritesAfterFounderLeft.test.ts) | not timed | An admin who removed the founder from Admins goes on making notes. The founder reads those that Members can open, and not the others. | Accepting the renewed root key. | None. |

## Simulator features that would help

Only the first is needed by a `needs sim feature` row. The others would let the
simulator take over device behavior from rows that now have another verdict.

| Feature | Files |
| --- | --- |
| `POST /documents` and `/containers/with-metadata-document` | `downloadHistory`. Also the create retries and `oversizedCreate`. |
| Commit a request other than an edit, then lose its response | `containerMoveReplay`, the create retries, `documentPurge`, `organizationCreationRetry` |
| `/link`, `/unlink`, `/move`, and purge | `createRetryAfterPeerChange`, `createRetryAfterFolderChange`, `containerCreateRetryAfterPeerDelete`, `containerMoveReplay`, `takenBackMove` |
| A writer that signs a false span | The `falseSpan*` files and `allVoidUnlink` |
| A second app user with grants that change | Every file that shares |
| Fail one chosen route | `deviceFirstCatchUp` |

## Leads for speeding up scenarios

See [bob-and-alice-speed-leads.md](bob-and-alice-speed-leads.md) for the harness
speed-up notes and intentional waits.
