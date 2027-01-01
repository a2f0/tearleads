import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const HISTORY_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/container-keying/PrincipalRecoveryReuse",
    `
    principal-reuse-skips-discovery | DiscoverEachOperation=FALSE, MaxHints=0 | FreshPerOperation | Completed local stages must not replace each operation's discovery of the server-current head (#2522).
    principal-reuse-shortcuts-partial-stage | ShortcutRequiresComplete=FALSE | AcceptedHeadVerified | Only a completed stage of the exact pinned head may skip its history read (#2522).
    principal-reuse-refuses-stored-current | ReplayRejectedStoredCurrent=FALSE | HonestServerNeverRefused | Rejected stored current artifacts must replay online instead of refusing the honest server (#2522).
    principal-reuse-memo-outlives-operation | MemoPerOperation=FALSE | FreshPerOperation | A recovery memo must not outlive the operation that discovered its head (#2522).
    principal-reuse-ignores-hint | EvictOnHint=FALSE | NoStaleAfterHint | An organization hint must evict the in-flight operation's recovered directory (#2522).
    principal-reuse-stamps-post-read-epoch | StampObservedEpoch=FALSE | NoStaleAfterHint | A memo entry must keep the epoch observed before its reads, not the one current when it is stored (#2522).
    principal-reuse-after-producer-expiry | CarryProducerLifetime=FALSE | NoUseAfterProducerExpiry | A reused value must stay bound to its producer's lifetime until its point of use (#2522).
    principal-reuse-ignores-advanced-pin | EvictOnCheckpoint=FALSE | ReuseCoversPin | A durable pin past the memoized directory must evict it (#2522).
    principal-reuse-primes-unacknowledged-head | PrimeRequiresAcknowledgement=FALSE | PinCommitted | Provisioning may prime only founding heads the server acknowledged committing (#2522).
    principal-reuse-primes-after-scope-switch | PrimeChecksScope=FALSE | NoPrimeAfterScopeSwitch | Priming must not write durable state after its provisioning identity or database changed (#2522).
    principal-reuse-trusts-any-unchanged | UnchangedNamesHeld=FALSE | FreshPerOperation | A conditional discovery may reuse the held head only when the unchanged reply names exactly it (#2711).
    principal-reuse-resumes-partial-prefix | ResumeRequiresVerifiedPrefix=FALSE | AcceptedHeadVerified | Incremental prefix continuation may resume only from a completed verified prefix, never a partial one (#3424).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/container-keying/PrincipalHistoryResume",
    `
    principal-resume-saves-unchecked-progress | InventSavedProgress=TRUE | NoInventedProgress | Saved progress cannot attest a page the verifier never checked.
    principal-resume-saves-forgotten-authority | ForgetSavedAuthority=TRUE | AuthorityProgress | Saving must preserve authority independently of restoration.
    principal-resume-trusts-unsealed-progress | TrustUnsealed=TRUE | NoInventedProgress | Untrusted serialized progress cannot stand in for locally checked history.
    principal-resume-ignores-local-binding | IgnoreBinding=TRUE | ProgressBinding | Saved progress must bind its local key, revision and verification inputs.
    principal-resume-forgets-authority | ForgetAuthority=TRUE | AuthorityProgress | Restarting must preserve external-authority continuity.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/container-keying/PrincipalHistoryPages",
    `
    principal-history-page-citation-regression | RefuseCitationRegression=FALSE | AuthorityProgress | A page citing an authority head below the one already observed would roll the authority back.
    principal-history-page-over-strict-citation | RequireUnchangedAuthority=TRUE | HonestPagesAccepted | Refusing a page because it cites a newer authority would strand an honest device's history.
    principal-page-publishes-unchecked-progress | PublishEarly=TRUE | OnlyCheckedPagesAdvance | A rejected page must not advance locally verified history (#2448).
    principal-page-forgets-external-authority | ForgetAuthority=TRUE | AuthorityProgress | Uncited pages must preserve the last verified authority reference (#2448).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/container-keying/PrincipalHistory",
    `
    principal-history-write-cap-blocks-revocation | CapWrites=TRUE | RevocationAvailable | An authorized principal revocation must advance beyond the former history ceiling (#2442).
    principal-history-cold-recovery-cap | CapReads=TRUE | RecoveryCanProgress | Cache loss must not strand a previously accepted principal history (#2442).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/container-keying/ManifestHistory",
    `
    manifest-history-cold-read-bound | IterativeVerification=FALSE | HonestReadsAvailable | A warm accepted history must remain readable after cache eviction.
    manifest-history-mutation-cap-blocks-revocation | CapMutations=TRUE | RevocationAvailable | Limiting accepted history length cannot refuse an otherwise authorized revocation.
    manifest-citation-cites-hashes-without-bytes | CiteHeldBytes=FALSE | HonestCitedReadsAccepted | A device may cite only manifests whose verified bytes it can resend into verification (#2522).
    manifest-citation-omits-uncited | OmitOnlyCited=FALSE | HonestCitedReadsAccepted | The API may omit only manifests the request cited, never what it believes the device holds (#2522).
    manifest-rotation-counts-against-same-key-budget | RotationBypassesBudget=FALSE | RekeyAvailable | A rekey refused by the same-key manifest budget leaves an overflowed container, whose targets no longer resolve, with no mutation that can start a new key.
    `,
  ),
];
