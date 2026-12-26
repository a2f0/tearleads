import {
  flagNegativeControls,
  type NegativeControl,
} from "./protocolNegativeControlTypes";

export const TYPED_PLACE_CONSENT_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  flagNegativeControls(
    "formal/tla/local-trust/TypedPlaceConsent.tla",
    "formal/tla/local-trust/TypedPlaceConsent.cfg",
    [
      [
        "typed-place-recovery-omits-sentinel",
        "RecordRecoveryPlace",
        "FALSE",
        "invariant",
        "NoUnconsentedDisclosure",
        "Typing while hidden in Recovery without recording an author-only sentinel lets a later shared listing and edit disclose the Recovery edit (#4314).",
      ],
      [
        "typed-place-overwrites-first-place",
        "PreserveFirstTypedPlace",
        "FALSE",
        "invariant",
        "NoUnconsentedDisclosure",
        "Overwriting the first typed place on a later edit lets an unsigned listing move disclose earlier unsent edits to a wider audience.",
      ],
      [
        "typed-place-skips-signed-check",
        "CheckSignedPlace",
        "FALSE",
        "invariant",
        "NoUnconsentedDisclosure",
        "Skipping the signed-place reader check uploads edits typed under a private listing to a shared signed folder.",
      ],
      [
        "typed-place-recheck-wipes-recovery-sentinel",
        "KeepRecoverySentinelOnRecheck",
        "FALSE",
        "invariant",
        "NoUnconsentedDisclosure",
        "Wiping the Recovery sentinel during listing recheck lets a later shared listing and edit overwrite consent for the earlier Recovery edit (#4314).",
      ],
      [
        "typed-place-confirm-ignores-held-path",
        "ConfirmMatchesHeldPath",
        "FALSE",
        "invariant",
        "NoUnconsentedDisclosure",
        "Confirming a held place without matching the displayed held_path approves a newer shared folder the user was never shown.",
      ],
      [
        "typed-place-restore-keeps-stale-place",
        "ResetRestoredPlace",
        "FALSE",
        "invariant",
        "NoUnconsentedDisclosure",
        "Keeping a mismatched typed place from a restored backup lets unsent work shown privately upload to a shared folder without confirmation.",
      ],
      [
        "typed-place-always-holds",
        "AlwaysHold",
        "TRUE",
        "liveness",
        "QuiescentProgress",
        "Holding every edit unconditionally satisfies safety vacuously; QuiescentProgress must reject an over-strict hold rule.",
      ],
    ],
  );
