import type { NegativeControl } from "./protocolNegativeControlTypes";

const PROFILE_MODULE =
  "formal/tla/local-trust/identity/ProfileDocumentIdentity.tla";
const PROFILE_CONFIG =
  "formal/tla/local-trust/identity/ProfileDocumentIdentity.cfg";
const ME_MODULE = "formal/tla/local-trust/identity/CanonicalMeSelection.tla";
const ME_CONFIG = "formal/tla/local-trust/identity/CanonicalMeSelection.cfg";
const ADDRESS_MODULE =
  "formal/tla/local-trust/identity/ContactAddressRecovery.tla";
const ADDRESS_CONFIG =
  "formal/tla/local-trust/identity/ContactAddressRecovery.cfg";

export const CONTACT_PROFILE_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "profile-missing-editor-pointer-creates-document",
    module: PROFILE_MODULE,
    config: PROFILE_CONFIG,
    constants: { AllowPointerBirth: "TRUE" },
    expect: { kind: "invariant", name: "ExplicitPointerNeverCreates" },
    why: "Opening an explicit profile pointer must not become creation when the existing stream cannot be resolved.",
  },
  {
    id: "profile-occupied-preferred-id-overrides-pointer",
    module: PROFILE_MODULE,
    config: PROFILE_CONFIG,
    constants: { PreferKnownPointer: "FALSE" },
    expect: { kind: "invariant", name: "ResolvedTargetIsExpected" },
    why: "A known profile pointer must beat an unrelated stream occupying the preferred creation-local id.",
  },
  {
    id: "profile-derived-id-overrides-persisted-identity",
    module: PROFILE_MODULE,
    config: PROFILE_CONFIG,
    constants: { RespectPersistedIdentity: "FALSE" },
    expect: { kind: "invariant", name: "ResolvedTargetIsExpected" },
    why: "An alias's planned id must not replace its persisted current or recovery identity.",
  },
  {
    id: "profile-refuses-discovered-alias-forever",
    module: PROFILE_MODULE,
    config: PROFILE_CONFIG,
    constants: { ReuseDiscovered: "FALSE" },
    expect: { kind: "liveness", name: "RequestedProfileEventuallyOpens" },
    why: "Ignoring an existing materialized alias refuses a usable profile despite stable scope and fair local work.",
  },
  {
    id: "profile-stale-lookup-or-open-completes",
    module: PROFILE_MODULE,
    config: PROFILE_CONFIG,
    constants: { CheckCurrentScope: "FALSE" },
    expect: { kind: "invariant", name: "NoStaleEffects" },
    why: "A lookup or open finishing after request expiry must not publish an old identity or start another effect.",
  },
  {
    id: "profile-reopen-reseeds-existing-payload",
    module: PROFILE_MODULE,
    config: PROFILE_CONFIG,
    constants: { PreserveExistingPayload: "FALSE" },
    expect: { kind: "invariant", name: "ExistingPayloadSurvives" },
    why: "Creation defaults must not overwrite retained content when reopening the same profile stream.",
  },
  {
    id: "profile-late-discovery-allows-second-birth",
    module: PROFILE_MODULE,
    config: PROFILE_CONFIG,
    constants: { RefuseAliasBirth: "FALSE" },
    expect: { kind: "invariant", name: "NoDuplicateStreamBirths" },
    why: "Discovery can commit after a lookup miss; the birth transaction must still refuse a second local history for that remote stream.",
  },
  {
    id: "canonical-me-adopts-matching-profile-fields",
    module: ME_MODULE,
    config: ME_CONFIG,
    constants: { RequireCanonicalStream: "FALSE" },
    expect: { kind: "invariant", name: "AcknowledgedOnlyCanonical" },
    why: "Matching self, user, or key fields on another document do not establish canonical personal Me.",
  },
  {
    id: "canonical-me-ignores-recovery-identity",
    module: ME_MODULE,
    config: ME_CONFIG,
    constants: { RespectPersistedIdentity: "FALSE" },
    expect: { kind: "invariant", name: "CanonicalBirthUnique" },
    why: "Deriving a new stream from a current-format recovery alias hides the existing canonical history and permits another birth.",
  },
  {
    id: "canonical-me-acknowledges-ineligible-target",
    module: ME_MODULE,
    config: ME_CONFIG,
    constants: { RequireWritableTarget: "FALSE" },
    expect: { kind: "invariant", name: "AcknowledgedOnlyWritable" },
    why: "Unavailable, read-only, or unsettled canonical targets cannot be acknowledged as successful self writes.",
  },
  {
    id: "canonical-me-accepts-stale-scope",
    module: ME_MODULE,
    config: ME_CONFIG,
    constants: { CheckCurrentScope: "FALSE" },
    expect: { kind: "invariant", name: "NoStaleEffects" },
    why: "Self-contact selection and acknowledgement must stay in their captured scope across awaits.",
  },
  {
    id: "canonical-me-reseeds-existing-content",
    module: ME_MODULE,
    config: ME_CONFIG,
    constants: { PreserveExistingContent: "FALSE" },
    expect: { kind: "invariant", name: "ExistingContentSurvives" },
    why: "Bootstrap may refresh identity fields but must preserve existing names, addresses, and unknown rows.",
  },
  {
    id: "contact-address-queue-skips-admission",
    module: ADDRESS_MODULE,
    config: ADDRESS_CONFIG,
    constants: { RequireAdmission: "FALSE" },
    expect: { kind: "invariant", name: "OnlyAdmittedEffects" },
    why: "Authority can expire after app preflight while a row mutation or recovery flush waits on the SDK write queue.",
  },
  {
    id: "contact-address-retry-forgets-original-authority",
    module: ADDRESS_MODULE,
    config: ADDRESS_CONFIG,
    constants: { KeepOriginalAuthority: "FALSE" },
    expect: { kind: "invariant", name: "OnlyAdmittedEffects" },
    why: "A new caller cannot revive an add draft whose original author or editor lifetime has expired.",
  },
  {
    id: "contact-address-skips-flush-and-clean-reconciliation",
    module: ADDRESS_MODULE,
    config: ADDRESS_CONFIG,
    constants: { RequireCleanReconciliation: "FALSE" },
    expect: { kind: "invariant", name: "OneRowPerDraft" },
    why: "Bypassing the whole flush-and-clean reconciliation barrier, including the mandatory flush, can duplicate a failed live add absent from the published snapshot; this is not a single-helper guard control.",
  },
  {
    id: "contact-address-refusal-forgets-uncertain-write",
    module: ADDRESS_MODULE,
    config: ADDRESS_CONFIG,
    constants: { PreserveUncertainty: "FALSE" },
    expect: { kind: "invariant", name: "UncertainCannotCancel" },
    why: "A later no-effect refusal must not make an earlier uncertain mutation cancellable as if it never happened.",
  },
  {
    id: "contact-address-allocated-id-acknowledges-no-write",
    module: ADDRESS_MODULE,
    config: ADDRESS_CONFIG,
    constants: { TrustAllocatedId: "TRUE" },
    expect: { kind: "invariant", name: "AcknowledgementIsDurable" },
    why: "The SDK may return an allocated add id without mutation, so that id alone cannot acknowledge durable address content.",
  },
  {
    id: "contact-address-stale-completion-acknowledged",
    module: ADDRESS_MODULE,
    config: ADDRESS_CONFIG,
    constants: { CheckCompletionScope: "FALSE" },
    expect: { kind: "invariant", name: "NoStaleAcknowledgement" },
    why: "An admitted write may persist after expiry, but its obsolete caller must not report a current success.",
  },
];
