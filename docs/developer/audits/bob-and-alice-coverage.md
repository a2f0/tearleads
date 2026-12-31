# Bob and Alice coverage map

What each test file in
[`packages/bob-and-alice`](../../../packages/bob-and-alice/) establishes,
which part of that only the real API can show, and what another suite already
covers. It is task B1 of
[#4105](https://github.com/a2f0/tearleads/issues/4105), first read from the code
at `cdba601a7`. Rows were added since, twenty of them from the code at
`ed7a23084`. Nothing was run for it.

The rows are on two pages:

- [Files that need not wait](bob-and-alice-coverage/current-verdicts.md):
  `keep`, `speed up`, `needs sim feature`, and `retire`.
- [Files that wait for Phase 4](bob-and-alice-coverage/after-phase-4.md).

Seconds are sums of test cases from
[`test-timings.json`](../../../packages/bob-and-alice/test-timings.json), without
hooks. Four files run at a time, so they are not elapsed time.

## Summary

| Verdict | Files | Seconds |
| --- | --- | --- |
| `keep` | 51 | 856.3 |
| `speed up` | 5 | 309.5 |
| `needs sim feature` | 1 | 2.7 |
| `retire` | 1 | 0.1 |
| `after Phase 4` | 54 | 2,102.5 |
| Total | 112 | 3,271.1 |

- Almost nothing can be retired: the one `retire` row saves 0.1 seconds.
- Almost two thirds of the time waits for Phase 4 of
  [#4060](https://github.com/a2f0/tearleads/issues/4060), which moves the
  remaining TypeScript organization, sign-in, and container signing workflows
  into `tearleads-engine`.
- The cuts in the `speed up` rows that were worth making are done. What is left
  is in the [shared costs](#leads-for-speeding-up-scenarios). The seconds above
  are from before the last one, in `createRetryAfterPeerChange`, which saves
  about 60.

There were 112 test files at the time of the audit: 105 scenarios, 6 harness
tests, and `bobAndAlice.test.ts` (since retired under B4).
The timings table has them all, as CI measured them on 24 December 2026.

## How the verdicts were given

- `keep`: what the file asserts is the API's answer, or the file tests the
  harness. One exception remains: `lostAttachment` lacks a test of the page and
  the download together (`duplicateQueuedEdit` has since been retired to
  `tearleads-sim`).
- `speed up`: the file stays, but a cost specific to it could go without
  losing an assertion.
- `retire`: named tests assert everything the file does.
- `needs sim feature`: the simulator could show it if it gained the named
  feature.
- `after Phase 4`: mostly device behavior around groups, sharing, revocation,
  key rotation, or folder moves. These files stay whole until then.

A file that shares a folder only as setup is still never `retire` or
`needs sim feature`. Its row says so. `speed up` can still apply
to a file about sharing: only setup or repetition goes, and every assertion stays.

The simulator checks no access and no signatures, so a server refusal is never
counted as covered by it. Its other limits are in
[where the simulator differs from the API](../../sync/rust-sync-engine-and-simulator.md#where-the-simulator-differs-from-the-api).

### Covering tests

The rows name these tests. "Sim" is `tearleads-sim`, and "live" is a
test against the real API, run by `bun run test:rust-live-api` in CI.

| Suite | File | Tests cited |
| --- | --- | --- |
| Sim | [`app_scenario_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_scenario_tests.rs) | `an_offline_queue_drains_on_reconnect`, `an_edit_whose_answer_was_lost_is_stored_once_after_restart`, `two_quick_edits_and_restart_queue_each_edit_once`, `a_restart_reads_only_what_changed` |
| Sim | [`app_slice_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_slice_tests.rs) | `every_slice_shows_what_synced` |
| Sim | [`convergence_tests.rs`](../../../packages/core/crates/tearleads-sim/src/convergence_tests.rs) | `update_id_conflict_rekey_and_peer_refusal_rebase_converge`, `attachment_upload_stale_stage_reuse_hydration_and_detach` |
| Sim | [`adversarial_tests.rs`](../../../packages/core/crates/tearleads-sim/src/adversarial_tests.rs) | `rejects_spoofed_auth_user_and_enforces_fail_closed_org_pauses`, `terminal_purge_irreversibility_blocks_dishonest_relist` |
| Sim server | [`server_lane_tests.rs`](../../../packages/core/crates/tearleads-sim/src/server/server_lane_tests.rs) | `a_hint_reaches_peers_that_cover_the_folder`, `a_revoked_folder_hints_nobody`, `a_retried_upload_is_accepted_once` |
| Live | [`conformance_live_api.rs`](../../../packages/core/crates/tearleads-native/tests/conformance_live_api.rs) | `live_api_black_box_c_abi_auth_ws_org_and_sync` |
| Live | [`live_api_parity.rs`](../../../packages/core/crates/tearleads-host/tests/live_api_parity.rs) | `live_api_01_auth_device_chain_key_recovery_and_realtime_ws`, `live_api_02_containers_create_share_move_and_rekey`, `live_api_03_multi_device_crdt_sync_conflict_recovery_and_realtime_invalidation`, `live_api_04_encrypted_attachment_v2_round_trip`, `live_api_05_document_purge_proof_verification`, `live_api_06_principal_policy_sync_and_org_read_model_v6`, `live_api_07_catchup_propagates_access_below_root` |
| Live | [`live_api_cli.rs`](../../../packages/core/crates/tearleads-cli/tests/live_api_cli.rs) | `live_api_cli_end_to_end_register_sync_transfer_backup_seed_verify_and_refusals` |
| Live | [`cli_live_seed_persistence_tests.rs`](../../../packages/core/crates/tearleads-cli/src/cli_live_seed_persistence_tests.rs) | `live_api_cli_persistent_seed_roster_rerun_zero_member_signins_and_moved_folder_skip` |
| Live | [`cli_live_keepass_auth_tests.rs`](../../../packages/core/crates/tearleads-cli/src/keepass/cli_live_keepass_auth_tests.rs) | `live_api_cli_keepass_roundtrip_identities_switch_storage_clear_and_logout` |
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

The first rows did not count unit tests of the engine. Later rows name those
that were read for them. Some others sit close to these scenarios,
such as `sync_document_voids_tests.rs`, `executor_doc_adopt_tests.rs`, and
`tests_create_adoption_recovery.rs`. They were found by name and not read, so
check them before adding a simulator test for the same thing.

## Simulator features that would help

Only the first is needed by a `needs sim feature` row. The others would move
device behavior of other rows to the simulator. The files are examples: more of
them lose an answer, move a folder, or have a request refused, as their rows say.

| Feature | Files |
| --- | --- |
| `POST /documents` and `/containers/with-metadata-document` | `downloadHistory`. Also the create retries and `oversizedCreate`. |
| Commit a request other than an edit, then lose its response | `containerMoveReplay`, the create retries, `documentPurge`, `organizationCreationRetry`, `interruptedOrgCreation`, `interruptedDeviceEnrollment`, `takenBackMove`, `failedFolderChange` |
| `/link`, `/unlink`, `/move`, and purge | `createRetryAfterPeerChange`, `createRetryAfterFolderChange`, `containerCreateRetryAfterPeerDelete`, `containerMoveReplay`, `takenBackMove` |
| A writer that signs a false span | The `falseSpan*` files and `allVoidUnlink` |
| A second app user with grants that change | Every file that shares |
| Fail one chosen route | `deviceFirstCatchUp` |

## Leads for speeding up scenarios

See the [speed-up notes](bob-and-alice-speed-leads.md) for the harness and
intentional waits.
