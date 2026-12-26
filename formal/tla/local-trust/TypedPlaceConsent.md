# Typed place consent and Recovery hold

[`TypedPlaceConsent.tla`](./TypedPlaceConsent.tla) models consent tracking in
`document_typed_places`, verified signed-place checks against
`container_signed_places`, and `HeldByPlace` confirmation for one document's
unsent edits. Nothing signs a folder listing, so an untrusted server can hide a
note into Recovery or display it in one folder while its verified signed
placement encrypts it for another audience. The model proves that unsent edits
never leave for readers the user did not consent to, reproduces the open
issue #4314 Recovery-typing race when `RecordRecoveryPlace` is disabled, and
surfaces a second unimplemented narrowing requirement (`NarrowOnLaterEdit`) when
a lying listing hides or narrows a note between queued edits.

| Model action or predicate | Production seam |
| --- | --- |
| `TypeEdit`, `RecordRecoveryPlace`, `PreserveFirstTypedPlace`, `NarrowOnLaterEdit` | [`keep_typed_places`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) and [`keep_typed_places_for_attachment`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) record the displayed folders from `SHOWN_FOLDERS` before storing queued work and skip insertion while unsent work remains; recording the author-only slash sentinel when `SHOWN_FOLDERS` is empty (#4314) and narrowing an existing wider row on a later narrower edit are both unimplemented open protocol requirements |
| `LyingListingHide`, `LyingListingShow` | [`hold_listed_tombstones`](../../../packages/core/crates/tearleads-engine/src/sync/held_placements_listing.rs) and [`show_listed_placement`](../../../packages/core/crates/tearleads-engine/src/sync/held_placements_listing.rs) apply unsigned listing tombstones and live rows that can hide a note into Recovery or show it in a folder without changing its signed links |
| `BackupRestoreMismatch`, `ResetRestoredPlace` | [`hold_work_shown_elsewhere`](../../../packages/core/crates/tearleads-client/src/repos/restored_places.rs), invoked during restore by [`check_waiting_work`](../../../packages/core/crates/tearleads-engine/src/backup/waiting_work.rs), resets any restored typed-place row whose stored path disagrees with the displayed folder to the author-only sentinel |
| `CheckPlaceAndSend`, `CheckSignedPlace`, `AuthorOnlyNeverHeld` | [`outgoing_for_place`](../../../packages/core/crates/tearleads-engine/src/sync/signed_places.rs) and [`waits_for_signed_place`](../../../packages/core/crates/tearleads-engine/src/sync/signed_places.rs) call [`waits_for_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) to hold work as `OutgoingWrites.HeldByPlace` when the verified signed path adds a reader beyond the author and recorded places, while never holding author-only placements |
| `DisplayHoldPrompt` | [`name_held_places`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_held_places.rs) snapshots persisted held-place rows for pending-write UI prompts |
| `RecheckPlaces`, `KeepRecoverySentinelOnRecheck` | [`recheck_places_in`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), called by [`upsert_hydrated_container_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/containers_apply.rs) on container listing updates, and [`clear_held_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) clear held-path annotations and delete synthetic empty-path rows while keeping non-empty sentinel rows intact |
| `ConfirmHeldPlace`, `ConfirmMatchesHeldPath` | [`confirm_held_place_core`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_held_places.rs) delegates to [`confirm_held_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), which promotes the held path only when the persisted held path still matches the exact path shown to the user |
| `UserChooseFolder` | [`choose_folders`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), [`choose_shown_folders`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), and [`choose_folder_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) update recorded places when the user explicitly moves or links a document or folder |

## Open protocol requirements (#4314 and narrowing)

Two guards in this model specify protocol fixes that are not yet implemented in
[`keep_typed_places`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs):

1. **`RecordRecoveryPlace = TRUE` (#4314)**: Today, when a lying listing hides a
   note from every folder (`SHOWN_FOLDERS` is empty, so the UI shows it only in
   Recovery), `keep_typed_places` inserts zero rows. If a later listing shows
   the note in a shared folder and the user types a second edit,
   `keep_typed_places` sees no existing row, records the shared folder for the
   entire unsent batch, and uploads the earlier Recovery-typed edit to that
   shared audience without confirmation. Persisting a non-empty author-only
   sentinel (`path = '/'`, matching
   [`hold_work_shown_elsewhere`](../../../packages/core/crates/tearleads-client/src/repos/restored_places.rs))
   when `SHOWN_FOLDERS` is empty preserves consent across later edits and across
   `recheck_places_in` (`KeepRecoverySentinelOnRecheck = TRUE`), which deletes
   only synthetic `path = ''` rows.
2. **`NarrowOnLaterEdit = TRUE` (unimplemented narrowing)**: Today,
   `keep_typed_places` skips insertion whenever any row exists for the document.
   If the user types `e1` in `sharedA`, a lying tombstone hides the note into
   Recovery (or moves its listing to a narrower or disjoint folder), and the
   user types `e2` while `e1` is still unsent, keeping `sharedA` verbatim lets
   `e2` upload to `sharedA` without consent even after #4314 is fixed.
   Intersecting allowed readers on subsequent edits (`NarrowPlace`) closes this
   second disclosure path and should be tracked alongside #4314.

All other guards in the model (`PreserveFirstTypedPlace`, `CheckSignedPlace`,
`KeepRecoverySentinelOnRecheck`, `ConfirmMatchesHeldPath`, and
`ResetRestoredPlace`) map to implemented production seams.

## Bounds and abstractions

The model bounds one document, two sequential edits (`e1`, `e2`), three folders
(`private`, `sharedA`, `sharedB`) plus `recovery`, and one backup restore.
Multi-folder links, nested container chains, group-grant expansion, and
cryptographic verification are abstracted into each folder's external reader
set: `private` and `recovery` name no readers beyond the author, while
`sharedA` and `sharedB` each introduce a distinct external audience.

## Negative controls

Nine negative controls in
[`protocolTypedPlaceConsentNegativeControls.ts`](../../../scripts/protocol/protocolTypedPlaceConsentNegativeControls.ts)
disable one guard at a time and check that TLC reports the exact expected
violation:

- `typed-place-recovery-omits-sentinel` (`RecordRecoveryPlace = FALSE`)
  reproduces #4314 and violates `NoUnconsentedDisclosure`.
- `typed-place-overwrites-first-place` (`PreserveFirstTypedPlace = FALSE`)
  violates `NoUnconsentedDisclosure`.
- `typed-place-keeps-wider-first-place` (`NarrowOnLaterEdit = FALSE`) reproduces
  the unimplemented narrowing gap and violates `NoUnconsentedDisclosure`.
- `typed-place-skips-signed-check` (`CheckSignedPlace = FALSE`) violates
  `NoUnconsentedDisclosure`.
- `typed-place-recheck-wipes-recovery-sentinel`
  (`KeepRecoverySentinelOnRecheck = FALSE`) violates `NoUnconsentedDisclosure`.
- `typed-place-confirm-ignores-held-path` (`ConfirmMatchesHeldPath = FALSE`)
  violates `NoUnconsentedDisclosure`.
- `typed-place-restore-keeps-stale-place` (`ResetRestoredPlace = FALSE`)
  violates `NoUnconsentedDisclosure`.
- `typed-place-holds-author-only` (`AlwaysHold = TRUE`, no production seam)
  violates `AuthorOnlyNeverHeld`.
- `typed-place-always-holds` (`AlwaysHold = TRUE`, no production seam) violates
  `QuiescentProgress`, ensuring progress is not satisfied by refusing all sends.
