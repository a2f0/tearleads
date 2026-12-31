import { modelNegativeControls } from "./protocolNegativeControlConfig";

export const TYPED_PLACE_CONSENT_NEGATIVE_CONTROLS = modelNegativeControls(
  "formal/tla/local-trust/TypedPlaceConsent",
  `
  typed-place-recovery-omits-sentinel | RecordRecoveryPlace=FALSE | NoUnconsentedDisclosure | Typing while hidden in Recovery without recording an author-only sentinel lets a later shared listing and edit disclose the Recovery edit (#4314).
  typed-place-overwrites-first-place | PreserveFirstTypedPlace=FALSE | NoUnconsentedDisclosure | Overwriting the first typed place on a later edit lets an unsigned listing move disclose earlier unsent edits to a wider audience.
  typed-place-keeps-wider-first-place | NarrowOnLaterEdit=FALSE | NoUnconsentedDisclosure | Keeping a wider first typed place without narrowing when a later edit is typed in Recovery or a narrower folder discloses the later edit without consent.
  typed-place-skips-signed-check | CheckSignedPlace=FALSE | NoUnconsentedDisclosure | Skipping the signed-place reader check uploads edits typed under a private listing to a shared signed folder.
  typed-place-recheck-wipes-recovery-sentinel | KeepRecoverySentinelOnRecheck=FALSE | NoUnconsentedDisclosure | Wiping the Recovery sentinel during listing recheck lets a later shared listing and edit overwrite consent for the earlier Recovery edit (#4314).
  typed-place-confirm-ignores-held-path | ConfirmMatchesHeldPath=FALSE | NoUnconsentedDisclosure | Confirming a held place without matching the displayed held_path approves a newer shared folder the user was never shown.
  typed-place-restore-keeps-stale-place | ResetRestoredPlace=FALSE | NoUnconsentedDisclosure | Keeping a mismatched typed place from a restored backup lets unsent work shown privately upload to a shared folder without confirmation.
  typed-place-holds-author-only | AlwaysHold=TRUE | AuthorOnlyNeverHeld | Holding every edit unconditionally holds even author-only placements, which AuthorOnlyNeverHeld must reject.
  typed-place-always-holds | AlwaysHold=TRUE | liveness:QuiescentProgress | Holding every edit unconditionally satisfies safety vacuously; QuiescentProgress must reject an over-strict hold rule.
  `,
);
