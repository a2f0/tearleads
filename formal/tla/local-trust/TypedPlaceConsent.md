# Typed place consent and Recovery hold

[`TypedPlaceConsent.tla`](./TypedPlaceConsent.tla) models consent tracking in
`document_typed_places`, verified signed-place checks against
`container_signed_places`, and `HeldByPlace` confirmation for one document's
unsent edits. Nothing signs a folder listing, so an untrusted server can hide a
note into Recovery or display it in one folder while its verified signed
placement encrypts it for another audience. The model proves that unsent edits
never leave for readers the user did not consent to, and its negative controls
verify that disabling `RecordRecoveryPlace` (#4314) or `NarrowOnLaterEdit`
reopens unconsented disclosure when a lying listing hides or narrows a note
between queued edits.

| Model action or predicate | Production seam |
| --- | --- |
| `TypeEdit`, `RecordRecoveryPlace`, `PreserveFirstTypedPlace`, `NarrowOnLaterEdit` | [`keep_typed_places`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), [`keep_typed_places_for_attachment`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), and [`keep_places_of_all_unsent_work`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) record the displayed folders from `SHOWN_FOLDERS` before storing queued work, persist the author-only slash sentinel when no folder shows the document (#4314), preserve prior consent without widening while unsent work remains, and narrow existing rows against currently shown places on later edits (demoting unmatched held rows to synthetic empty paths and falling back to the Recovery sentinel when no shown folder remains) |
| `LyingListingHide`, `LyingListingShow` | [`hold_listed_tombstones`](../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_listing.rs) and [`show_listed_placement`](../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_listing.rs) apply unsigned listing tombstones and live rows that can hide a note into Recovery or show it in a folder without changing its signed links |
| `BackupRestoreMismatch`, `ResetRestoredPlace` | [`hold_work_shown_elsewhere`](../../../packages/core/crates/tearleads-client/src/repos/restored_places.rs), invoked during restore by [`check_waiting_work`](../../../packages/core/crates/tearleads-engine/src/backup/waiting_work.rs), resets any restored typed-place row whose stored path disagrees with the displayed folder to the author-only sentinel |
| `CheckPlaceAndSend`, `CheckSignedPlace`, `AuthorOnlyNeverHeld` | [`waits_for_signed_place`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/signed_places.rs) (called by [`edits_wait`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_finalize.rs) and [`outgoing_attachments`](../../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs)) calls [`waits_for_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) to hold work as `OutgoingWrites.HeldByPlace` when the verified signed path adds a reader beyond the author and recorded places, while never holding author-only placements |
| `DisplayHoldPrompt` | [`name_held_places`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_held_places.rs) snapshots persisted held-place rows for pending-write UI prompts |
| `RecheckPlaces`, `KeepRecoverySentinelOnRecheck` | [`recheck_places_in`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), called by [`upsert_hydrated_container_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) on container listing updates, and [`clear_held_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) clear held-path annotations and delete synthetic empty-path rows while keeping non-empty sentinel rows intact |
| `ConfirmHeldPlace`, `ConfirmMatchesHeldPath` | [`confirm_held_place_core`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_held_places.rs) delegates to [`confirm_held_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), which promotes the held path only when the persisted held path still matches the exact path shown to the user and cleans up any Recovery sentinel row once confirmed |
| `UserChooseFolder` | [`choose_folders`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), [`choose_shown_folders`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs), and [`choose_folder_place`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs) update recorded places when the user explicitly moves or links a document or folder |

## Implemented consent guards (#4314 and narrowing)

All safety guards in this model map to implemented production seams:

1. **`RecordRecoveryPlace = TRUE` (#4314)**: When a lying listing hides a note
   from every folder (or a folder fails resolution, so `SHOWN_FOLDERS` yields
   no resolvable path and the UI shows the note only in Recovery),
   [`keep_typed_places`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs)
   and [`keep_places_of_all_unsent_work`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs)
   persist the non-empty author-only sentinel (`container_id = ''`, `path = '/'`,
   matching
   [`hold_work_shown_elsewhere`](../../../packages/core/crates/tearleads-client/src/repos/restored_places.rs)).
   A later shared listing and second edit cannot overwrite that sentinel, and
   `recheck_places_in` (`KeepRecoverySentinelOnRecheck = TRUE`) deletes only
   synthetic `path = ''` rows.
2. **`NarrowOnLaterEdit = TRUE`**: While unsent work remains,
   [`keep_typed_places`](../../../packages/core/crates/tearleads-client/src/repos/typed_places.rs)
   narrows existing `document_typed_places` rows against the places currently
   shown — dropping unmatched unheld rows, demoting unmatched held rows to
   synthetic `path = ''` so open hold prompts remain valid, and falling back to
   the author-only Recovery sentinel when no previously consented folder is
   still shown. This prevents a later edit typed in Recovery, a private folder,
   or a disjoint folder from leaving under an earlier wider folder's consent.

All other guards (`PreserveFirstTypedPlace`, `CheckSignedPlace`,
`KeepRecoverySentinelOnRecheck`, `ConfirmMatchesHeldPath`, and
`ResetRestoredPlace`) likewise map to implemented production seams.

## Bounds and abstractions

The model bounds one document, two sequential edits (`e1`, `e2`), three folders
(`private`, `sharedA`, `sharedB`) plus `recovery`, and one backup restore.
Multi-folder links, nested container chains, group-grant expansion, and
cryptographic verification are abstracted into each folder's external reader
set: `private` and `recovery` name no readers beyond the author, while
`sharedA` and `sharedB` each introduce a distinct external audience.

## Negative controls

Nine negative controls in
[`protocolTypedPlaceConsentNegativeControls.ts`](../../../scripts/protocol/negative-controls/protocolTypedPlaceConsentNegativeControls.ts)
disable one guard at a time and check that TLC reports the exact expected
violation:

- `typed-place-recovery-omits-sentinel` (`RecordRecoveryPlace = FALSE`)
  reproduces #4314 and violates `NoUnconsentedDisclosure`.
- `typed-place-overwrites-first-place` (`PreserveFirstTypedPlace = FALSE`)
  violates `NoUnconsentedDisclosure`.
- `typed-place-keeps-wider-first-place` (`NarrowOnLaterEdit = FALSE`) reproduces
  the later-edit narrowing violation and violates `NoUnconsentedDisclosure`.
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
