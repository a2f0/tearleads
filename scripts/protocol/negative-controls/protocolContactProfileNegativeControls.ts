import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTACT_PROFILE_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/local-trust/identity/ProfileDocumentIdentity",
    `
    profile-missing-editor-pointer-creates-document | AllowPointerBirth=TRUE | ExplicitPointerNeverCreates | Opening an explicit profile pointer must not become creation when the existing stream cannot be resolved.
    profile-occupied-preferred-id-overrides-pointer | PreferKnownPointer=FALSE | ResolvedTargetIsExpected | A known profile pointer must beat an unrelated stream occupying the preferred creation-local id.
    profile-derived-id-overrides-persisted-identity | RespectPersistedIdentity=FALSE | ResolvedTargetIsExpected | An alias's planned id must not replace its persisted current or recovery identity.
    profile-refuses-discovered-alias-forever | ReuseDiscovered=FALSE | liveness:RequestedProfileEventuallyOpens | Ignoring an existing materialized alias refuses a usable profile despite stable scope and fair local work.
    profile-stale-lookup-or-open-completes | CheckCurrentScope=FALSE | NoStaleEffects | A lookup or open finishing after request expiry must not publish an old identity or start another effect.
    profile-reopen-reseeds-existing-payload | PreserveExistingPayload=FALSE | ExistingPayloadSurvives | Creation defaults must not overwrite retained content when reopening the same profile stream.
    profile-late-discovery-allows-second-birth | RefuseAliasBirth=FALSE | NoDuplicateStreamBirths | Discovery can commit after a lookup miss; the birth transaction must still refuse a second local history for that remote stream.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/identity/CanonicalMeSelection",
    `
    canonical-me-adopts-matching-profile-fields | RequireCanonicalStream=FALSE | AcknowledgedOnlyCanonical | Matching self, user, or key fields on another document do not establish canonical personal Me.
    canonical-me-ignores-recovery-identity | RespectPersistedIdentity=FALSE | CanonicalBirthUnique | Deriving a new stream from a current-format recovery alias hides the existing canonical history and permits another birth.
    canonical-me-acknowledges-ineligible-target | RequireWritableTarget=FALSE | AcknowledgedOnlyWritable | Unavailable, read-only, or unsettled canonical targets cannot be acknowledged as successful self writes.
    canonical-me-accepts-stale-scope | CheckCurrentScope=FALSE | NoStaleEffects | Self-contact selection and acknowledgement must stay in their captured scope across awaits.
    canonical-me-reseeds-existing-content | PreserveExistingContent=FALSE | ExistingContentSurvives | Bootstrap may refresh identity fields but must preserve existing names, addresses, and unknown rows.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/identity/ContactAddressRecovery",
    `
    contact-address-queue-skips-admission | RequireAdmission=FALSE | OnlyAdmittedEffects | Authority can expire after app preflight while a row mutation or recovery flush waits on the SDK write queue.
    contact-address-retry-forgets-original-authority | KeepOriginalAuthority=FALSE | OnlyAdmittedEffects | A new caller cannot revive an add draft whose original author or editor lifetime has expired.
    contact-address-skips-flush-and-clean-reconciliation | RequireCleanReconciliation=FALSE | OneRowPerDraft | Bypassing the whole flush-and-clean reconciliation barrier, including the mandatory flush, can duplicate a failed live add absent from the published snapshot; this is not a single-helper guard control.
    contact-address-refusal-forgets-uncertain-write | PreserveUncertainty=FALSE | UncertainCannotCancel | A later no-effect refusal must not make an earlier uncertain mutation cancellable as if it never happened.
    contact-address-allocated-id-acknowledges-no-write | TrustAllocatedId=TRUE | AcknowledgementIsDurable | The SDK may return an allocated add id without mutation, so that id alone cannot acknowledge durable address content.
    contact-address-stale-completion-acknowledged | CheckCompletionScope=FALSE | NoStaleAcknowledgement | An admitted write may persist after expiry, but its obsolete caller must not report a current success.
    `,
  ),
];
