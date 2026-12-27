import { ACKNOWLEDGEMENT_NEGATIVE_CONTROLS } from "./protocolAcknowledgementNegativeControls";
import { ANCESTOR_RECOVERY_NEGATIVE_CONTROLS } from "./protocolAncestorRecoveryNegativeControls";
import { ATTACHMENT_ACCESS_NEGATIVE_CONTROLS } from "./protocolAttachmentAccessNegativeControls";
import { ATTACHMENT_NEGATIVE_CONTROLS } from "./protocolAttachmentNegativeControls";
import { CONTACT_PROFILE_NEGATIVE_CONTROLS } from "./protocolContactProfileNegativeControls";
import { CONTAINER_ADOPTION_NEGATIVE_CONTROLS } from "./protocolContainerAdoptionNegativeControls";
import { CONTAINER_CLOCK_NEGATIVE_CONTROLS } from "./protocolContainerClockNegativeControls";
import { CONTAINER_DEPTH_NEGATIVE_CONTROLS } from "./protocolContainerDepthNegativeControls";
import { CONTAINER_GRANT_SCOPE_NEGATIVE_CONTROLS } from "./protocolContainerGrantScopeNegativeControls";
import { CONTAINER_INTEREST_NEGATIVE_CONTROLS } from "./protocolContainerInterestNegativeControls";
import { CONTAINER_MOVE_REPLAY_NEGATIVE_CONTROLS } from "./protocolContainerMoveReplayNegativeControls";
import { CONTENT_KEY_COMMITMENT_NEGATIVE_CONTROLS } from "./protocolContentKeyCommitmentNegativeControls";
import { CONTENT_WRITE_NEGATIVE_CONTROLS } from "./protocolContentWriteNegativeControls";
import { DEFERRED_TAIL_NEGATIVE_CONTROLS } from "./protocolDeferredTailNegativeControls";
import { DIRECT_GRANT_KEY_CURRENCY_NEGATIVE_CONTROLS } from "./protocolDirectGrantKeyCurrencyNegativeControls";
import { DISCOVERY_LANE_NEGATIVE_CONTROLS } from "./protocolDiscoveryLaneNegativeControls";
import { DOCUMENT_ADOPTION_NEGATIVE_CONTROLS } from "./protocolDocumentAdoptionNegativeControls";
import { DOCUMENT_KEYRING_NEGATIVE_CONTROLS } from "./protocolDocumentKeyringNegativeControls";
import { DOCUMENT_LISTING_NEGATIVE_CONTROLS } from "./protocolDocumentListingNegativeControls";
import { DOCUMENT_MOVE_NEGATIVE_CONTROLS } from "./protocolDocumentMoveNegativeControls";
import { GROUP_GRANT_REVOCATION_NEGATIVE_CONTROLS } from "./protocolGroupGrantRevocationNegativeControls";
import { HISTORICAL_POLICY_NEGATIVE_CONTROLS } from "./protocolHistoricalPolicyNegativeControls";
import { HISTORY_NEGATIVE_CONTROLS } from "./protocolHistoryNegativeControls";
import { MEMBER_IDENTITY_NEGATIVE_CONTROLS } from "./protocolMemberIdentityNegativeControls";
import { MEMBERSHIP_REVISION_NEGATIVE_CONTROLS } from "./protocolMembershipRevisionNegativeControls";
import { METADATA_LISTING_NEGATIVE_CONTROLS } from "./protocolMetadataListingNegativeControls";
import type { NegativeControl } from "./protocolNegativeControlTypes";
import { NO_BRICK_NEGATIVE_CONTROLS } from "./protocolNoBrickNegativeControls";
import { ORGANIZATION_DIRECTORY_KEY_NEGATIVE_CONTROLS } from "./protocolOrganizationDirectoryKeyNegativeControls";
import { OUTGOING_QUEUE_MERGE_NEGATIVE_CONTROLS } from "./protocolOutgoingQueueMergeNegativeControls";
import { PEER_OWNERSHIP_NEGATIVE_CONTROLS } from "./protocolPeerOwnershipNegativeControls";
import { PURGE_SCOPE_NEGATIVE_CONTROLS } from "./protocolPurgeScopeNegativeControls";
import { READ_MODEL_STAMP_NEGATIVE_CONTROLS } from "./protocolReadModelStampNegativeControls";
import { RECOVERY_NEGATIVE_CONTROLS } from "./protocolRecoveryNegativeControls";
import { RESTART_PROBE_NEGATIVE_CONTROLS } from "./protocolRestartProbeNegativeControls";
import { ROOT_ACCESS_PROPAGATION_NEGATIVE_CONTROLS } from "./protocolRootAccessPropagationNegativeControls";
import { SESSION_RETRY_NEGATIVE_CONTROLS } from "./protocolSessionRetryNegativeControls";
import { SIGNED_CONTAINER_DELETION_NEGATIVE_CONTROLS } from "./protocolSignedContainerDeletionNegativeControls";
import { STAGE_PROMOTION_NEGATIVE_CONTROLS } from "./protocolStagePromotionNegativeControls";
import { SYNC_HTTP_SLOT_NEGATIVE_CONTROLS } from "./protocolSyncHttpSlotNegativeControls";
import { SYNC_LANE_NEGATIVE_CONTROLS } from "./protocolSyncLaneNegativeControls";
import { SYSTEM_DESTINATION_NEGATIVE_CONTROLS } from "./protocolSystemDestinationNegativeControls";
import { SYSTEM_SLOT_FOLD_NEGATIVE_CONTROLS } from "./protocolSystemSlotFoldNegativeControls";
import { SYSTEM_SLOT_VERSIONS_NEGATIVE_CONTROLS } from "./protocolSystemSlotVersionsNegativeControls";
import { TERMINAL_ANCHOR_NEGATIVE_CONTROLS } from "./protocolTerminalAnchorNegativeControls";
import { TOMBSTONE_NEGATIVE_CONTROLS } from "./protocolTombstoneNegativeControls";
import { TRASH_PURGE_PLACEMENT_NEGATIVE_CONTROLS } from "./protocolTrashPurgePlacementNegativeControls";
import { TYPED_PLACE_CONSENT_NEGATIVE_CONTROLS } from "./protocolTypedPlaceConsentNegativeControls";
import { USER_DEVICE_CHAIN_NEGATIVE_CONTROLS } from "./protocolUserDeviceChainNegativeControls";
import { VOID_UPDATE_NEGATIVE_CONTROLS } from "./protocolVoidUpdateNegativeControls";

/**
 * Registered fault injections into bounded protocol configurations. Each
 * control disables a production guard and names the exact violation required
 * by checkProtocolNegativeControls.ts; positive runs check the intact rules.
 */

export const NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...ACKNOWLEDGEMENT_NEGATIVE_CONTROLS,
  ...ANCESTOR_RECOVERY_NEGATIVE_CONTROLS,
  ...PURGE_SCOPE_NEGATIVE_CONTROLS,
  ...SESSION_RETRY_NEGATIVE_CONTROLS,
  ...DIRECT_GRANT_KEY_CURRENCY_NEGATIVE_CONTROLS,
  ...SIGNED_CONTAINER_DELETION_NEGATIVE_CONTROLS,
  ...STAGE_PROMOTION_NEGATIVE_CONTROLS,
  ...SYNC_HTTP_SLOT_NEGATIVE_CONTROLS,
  ...SYNC_LANE_NEGATIVE_CONTROLS,
  ...HISTORY_NEGATIVE_CONTROLS,
  ...MEMBER_IDENTITY_NEGATIVE_CONTROLS,
  ...METADATA_LISTING_NEGATIVE_CONTROLS,
  ...DISCOVERY_LANE_NEGATIVE_CONTROLS,
  ...DOCUMENT_LISTING_NEGATIVE_CONTROLS,
  ...NO_BRICK_NEGATIVE_CONTROLS,
  ...CONTAINER_DEPTH_NEGATIVE_CONTROLS,
  ...CONTAINER_GRANT_SCOPE_NEGATIVE_CONTROLS,
  ...GROUP_GRANT_REVOCATION_NEGATIVE_CONTROLS,
  ...CONTAINER_INTEREST_NEGATIVE_CONTROLS,
  ...HISTORICAL_POLICY_NEGATIVE_CONTROLS,
  ...ATTACHMENT_ACCESS_NEGATIVE_CONTROLS,
  ...ATTACHMENT_NEGATIVE_CONTROLS,
  ...CONTACT_PROFILE_NEGATIVE_CONTROLS,
  ...CONTENT_WRITE_NEGATIVE_CONTROLS,
  ...TOMBSTONE_NEGATIVE_CONTROLS,
  ...DOCUMENT_MOVE_NEGATIVE_CONTROLS,
  ...DEFERRED_TAIL_NEGATIVE_CONTROLS,
  ...OUTGOING_QUEUE_MERGE_NEGATIVE_CONTROLS,
  ...VOID_UPDATE_NEGATIVE_CONTROLS,
  ...CONTENT_KEY_COMMITMENT_NEGATIVE_CONTROLS,
  ...DOCUMENT_KEYRING_NEGATIVE_CONTROLS,
  ...PEER_OWNERSHIP_NEGATIVE_CONTROLS,
  ...RECOVERY_NEGATIVE_CONTROLS,
  ...RESTART_PROBE_NEGATIVE_CONTROLS,
  ...ROOT_ACCESS_PROPAGATION_NEGATIVE_CONTROLS,
  ...CONTAINER_ADOPTION_NEGATIVE_CONTROLS,
  ...DOCUMENT_ADOPTION_NEGATIVE_CONTROLS,
  ...CONTAINER_CLOCK_NEGATIVE_CONTROLS,
  ...CONTAINER_MOVE_REPLAY_NEGATIVE_CONTROLS,
  ...ORGANIZATION_DIRECTORY_KEY_NEGATIVE_CONTROLS,
  ...READ_MODEL_STAMP_NEGATIVE_CONTROLS,
  ...MEMBERSHIP_REVISION_NEGATIVE_CONTROLS,
  ...TRASH_PURGE_PLACEMENT_NEGATIVE_CONTROLS,
  ...TYPED_PLACE_CONSENT_NEGATIVE_CONTROLS,
  {
    id: "purged-queue-starts-remote-create",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { CheckDurableRow: "FALSE" },
    expect: { kind: "invariant", name: "PurgedQueueDoesNotStart" },
    why: "A queued in-memory store must not begin remote creation after its durable document row was purged.",
  },
  {
    id: "purged-queue-clears-replacement",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { CheckCurrentGeneration: "FALSE" },
    expect: { kind: "invariant", name: "ReplacementStoreSurvives" },
    why: "A missing-row read from an obsolete generation must not clear a replacement store.",
  },
  {
    id: "unacknowledged-create-seed-settles",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { RequireSeedAcknowledgement: "FALSE" },
    expect: { kind: "invariant", name: "SettledSeedIsCommitted" },
    why: "A create acknowledgement that does not name the seed (a plain fallback) must not settle the queued row (#2585).",
  },
  {
    id: "adopted-create-drops-seed",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { KeepSeedOnAdoption: "FALSE" },
    expect: { kind: "invariant", name: "SettledSeedIsCommitted" },
    why: "Adopting a create whose response was lost must keep the seed queued: the lost attempt may have been the plain fallback (#2585).",
  },
  {
    id: "planned-id-hint-dropped-before-create-response",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { KeepPlannedIdHints: "FALSE" },
    expect: { kind: "invariant", name: "PeerEditIsPulled" },
    why: "A peer edit hinted before the create response installs the document id must still mark the store pending: the seeded create skips its pull (#2585).",
  },
  {
    id: "seeded-create-clears-post-submit-signal",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { ClearOnlyConsumedSignal: "FALSE" },
    expect: { kind: "invariant", name: "PeerEditIsPulled" },
    why: "Settling a seed may answer only the signal its pass consumed before submission; a later peer hint must still lead to a pull (#2585).",
  },
  {
    id: "bind-carry-settles-on-plain-bind",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { RequireCarryAcknowledgement: "FALSE" },
    expect: { kind: "invariant", name: "SettledSeedIsCommitted" },
    why: "A refused carry falls back to a plain bind whose acknowledgement names no update; settling the row on it strands content the server never received (#2726).",
  },
  {
    id: "bind-carry-row-syncs-before-bind",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { SyncWaitsForBind: "FALSE" },
    expect: { kind: "invariant", name: "CarriedContentNamesBoundAttachment" },
    why: "A deferred first update synced before its attachment's bind lands publishes content naming an attachment the server has not bound (#2726).",
  },
  {
    id: "bind-carry-commits-outside-bind",
    module: "formal/tla/local-trust/QueuedDocumentCreate.tla",
    config: "formal/tla/local-trust/QueuedDocumentCreate.cfg",
    constants: { CarryCommitsWithBinding: "FALSE" },
    expect: { kind: "invariant", name: "CarriedContentNamesBoundAttachment" },
    why: "The carried update must commit in the bind's transaction after the binding row; committed on its own, a refused bind leaves it naming an unbound attachment (#2726).",
  },
  {
    id: "host-restore-binds-a-switched-identity",
    module: "formal/tla/local-trust/UnacknowledgedInput.tla",
    config: "formal/tla/local-trust/UnacknowledgedInput.cfg",
    constants: { CheckRestoreIdentity: "FALSE" },
    expect: { kind: "invariant", name: "HostRestoresKeepIdentity" },
    why: "An async host restore can finish after the SDK changes identity but before React cancels the old effect (#2266).",
  },
  {
    id: "discovery-replaces-pending-links",
    module: "formal/tla/local-trust/UnacknowledgedInput.tla",
    config: "formal/tla/local-trust/UnacknowledgedInput.cfg",
    constants: { DeferLinkDiscovery: "FALSE" },
    expect: { kind: "invariant", name: "PendingLinksKeepIntent" },
    why: "Deferring the document row is insufficient if discovery still replaces its pending container links (#2266).",
  },

  {
    id: "container-metadata-without-owner-scope",
    module: "formal/tla/container-keying/ContainerDeletion.tla",
    config: "formal/tla/container-keying/ContainerDeletion.cfg",
    constants: { CheckMetadataScope: "FALSE" },
    expect: { kind: "invariant", name: "MetadataStaysWithOwner" },
    why: "A live reserved metadata ID must not be created under an unrelated container whose content would disappear on metadata teardown (#2266).",
  },
  {
    id: "directory-scope",
    module: "formal/tla/local-trust/OrganizationScope.tla",
    config: "formal/tla/local-trust/OrganizationScope.cfg",
    constants: { RequireDirectoryScope: "FALSE" },
    expect: { kind: "invariant", name: "CachedGroupsHaveSignedScope" },
    why: "A signed directory from another organization cannot bind a group to the requested scope (#2266).",
  },
  {
    id: "directory-head",
    module: "formal/tla/local-trust/OrganizationScope.tla",
    config: "formal/tla/local-trust/OrganizationScope.cfg",
    constants: { RequireDirectoryHead: "FALSE" },
    expect: { kind: "invariant", name: "CachedGroupsHaveSignedScope" },
    why: "The group chain must contain the head authenticated by the signed organization directory (#2266).",
  },
  {
    id: "directory-historical-reference",
    module: "formal/tla/local-trust/OrganizationScope.tla",
    config: "formal/tla/local-trust/OrganizationScope.cfg",
    constants: { RequireReferenceCurrent: "TRUE" },
    expect: { kind: "invariant", name: "HistoricalReferencesRemainCacheable" },
    why: "A current directory head also authenticates its verified predecessors; exact reference currency bricks historical key recovery (#2266).",
  },
  {
    id: "container-parent-scope",
    module: "formal/tla/local-trust/OrganizationScope.tla",
    config: "formal/tla/local-trust/OrganizationScope.cfg",
    constants: { RequireParentScope: "FALSE" },
    expect: { kind: "invariant", name: "ParentEdgesStayInOrganization" },
    why: "A writable parent in another organization cannot authorize container creation or movement (#2266).",
  },
  ...SYSTEM_DESTINATION_NEGATIVE_CONTROLS,
  ...SYSTEM_SLOT_FOLD_NEGATIVE_CONTROLS,
  ...SYSTEM_SLOT_VERSIONS_NEGATIVE_CONTROLS,
  ...TERMINAL_ANCHOR_NEGATIVE_CONTROLS,
  {
    id: "container-delete-without-live-row-check",
    module: "formal/tla/container-keying/ContainerDeletion.tla",
    config: "formal/tla/container-keying/ContainerDeletion.cfg",
    constants: { CheckLiveContainer: "FALSE" },
    expect: { kind: "invariant", name: "LinkedDocumentsHaveLiveContainer" },
    why: "A retained signed head is insufficient to authorize a new document in a deleted container (#2266).",
  },
  {
    id: "container-delete-without-shared-lock",
    module: "formal/tla/container-keying/ContainerDeletion.tla",
    config: "formal/tla/container-keying/ContainerDeletion.cfg",
    constants: { SerializeDeletion: "FALSE" },
    expect: { kind: "invariant", name: "LinkedDocumentsHaveLiveContainer" },
    why: "Deletion can pass its emptiness check while an authorized document create is uncommitted.",
  },
  {
    id: "container-delete-releases-metadata-id",
    module: "formal/tla/container-keying/ContainerDeletion.tla",
    config: "formal/tla/container-keying/ContainerDeletion.cfg",
    constants: { PreserveMetadataReservation: "FALSE" },
    expect: { kind: "invariant", name: "RetiredMetadataIsNeverRecreated" },
    why: "Dropping the metadata reservation allows a new history to reuse a retired document ID (#2266).",
  },
  {
    id: "discovery-adopts-pending-create",
    module: "formal/tla/local-trust/UnacknowledgedInput.tla",
    config: "formal/tla/local-trust/UnacknowledgedInput.cfg",
    constants: { DeferDiscoveryAdoption: "FALSE" },
    expect: { kind: "invariant", name: "AdoptionHasVerifiedScope" },
    why: "An unsigned listing can stamp a pending create and redirect its queued edits (#2266).",
  },
  {
    id: "login-rebinds-acknowledged-identity",
    module: "formal/tla/local-trust/UnacknowledgedInput.tla",
    config: "formal/tla/local-trust/UnacknowledgedInput.cfg",
    constants: { EnforceLoginBinding: "FALSE" },
    expect: { kind: "action", name: "AcknowledgmentsNeverChange" },
    why: "A dishonest auth response rebinds a previously acknowledged signing identity to another user ID (#2266).",
  },
  {
    id: "reboot-rebinds-durable-signing-identity",
    module: "formal/tla/local-trust/DurableIdentityBinding.tla",
    config: "formal/tla/local-trust/DurableIdentityBinding.cfg",
    constants: { CheckReverseBinding: "FALSE" },
    expect: { kind: "invariant", name: "SigningFingerprintsHaveOneUser" },
    why: "A fresh session accepts a second user for an already pinned signing fingerprint after losing volatile acknowledgments (#2329).",
  },
  {
    id: "login-replaces-pinned-identity",
    module: "formal/tla/local-trust/DurableIdentityBinding.tla",
    config: "formal/tla/local-trust/DurableIdentityBinding.cfg",
    constants: { CheckPinCompare: "FALSE" },
    expect: { kind: "action", name: "PinsNeverChange" },
    why: "A login presenting another signing key for a pinned user must not replace the pin.",
  },
  {
    id: "admission-accepts-observed-pin",
    module: "formal/tla/local-trust/DurableIdentityBinding.tla",
    config: "formal/tla/local-trust/DurableIdentityBinding.cfg",
    constants: { CheckAdmissionProvenance: "FALSE" },
    expect: { kind: "invariant", name: "AdmittedUsersAreLinked" },
    why: "Admission must not accept a pin observed from the server in place of an identity link (#2695).",
  },
  {
    id: "observed-lowers-linked-pin",
    module: "formal/tla/local-trust/DurableIdentityBinding.tla",
    config: "formal/tla/local-trust/DurableIdentityBinding.cfg",
    constants: { RaiseProvenanceOnly: "FALSE" },
    expect: { kind: "action", name: "ProvenanceOnlyRises" },
    why: "A later server answer must not demote a linked or self pin to observed (#2695).",
  },
  {
    id: "unverified-warmup-pins-org-identity",
    module: "formal/tla/local-trust/DurableIdentityBinding.tla",
    config: "formal/tla/local-trust/DurableIdentityBinding.cfg",
    constants: { HoldBeforeVerify: "FALSE" },
    expect: { kind: "invariant", name: "OrgObservedPinsAreVerified" },
    why: "Warmup must hold fetched identities until verified before pinning (#4527).",
  },
  {
    id: "login-finishes-under-switched-identity",
    module: "formal/tla/local-trust/UnacknowledgedInput.tla",
    config: "formal/tla/local-trust/UnacknowledgedInput.cfg",
    constants: { CheckLoginIdentity: "FALSE" },
    expect: { kind: "invariant", name: "LoginsKeepIdentity" },
    why: "A login that finishes after the device switched identity must not acknowledge its user for the new identity.",
  },
  {
    id: "deleted-container-grant-blocks-policy",
    module: "formal/tla/container-keying/PrincipalReferenceProgress.tla",
    config: "formal/tla/container-keying/PrincipalReferenceProgress.cfg",
    constants: { FilterDeletedGrants: "FALSE" },
    expect: { kind: "invariant", name: "DeletedGrantsDoNotBlockProgress" },
    why: "A deleted container retains its signed grant but must not block group rotation (#2365 finding 4).",
  },
  {
    id: "container-grant-selects-old-group-key",
    module: "formal/tla/container-keying/PrincipalReferenceProgress.tla",
    config: "formal/tla/container-keying/PrincipalReferenceProgress.cfg",
    constants: { EnforceCurrent: "FALSE" },
    expect: { kind: "invariant", name: "CommittedReferencesAreCurrent" },
    why: "A new grant can select an older group key when only predecessor monotonicity is enforced (#2266).",
  },
  {
    id: "container-successor-regresses-group-reference",
    module: "formal/tla/container-keying/PrincipalReferenceProgress.tla",
    config: "formal/tla/container-keying/PrincipalReferenceProgress.cfg",
    constants: { EnforceProgress: "FALSE" },
    expect: { kind: "action", name: "HeldReferencesNeverRegress" },
    why: "A dishonest server can serve a signed successor that reintroduces an older group reference (#2266).",
  },
  ...USER_DEVICE_CHAIN_NEGATIVE_CONTROLS,
];

export type { ParsedConfig } from "./protocolNegativeControlConfig";
export {
  parseConfig,
  renderNegativeControlConfig,
  violationPattern,
} from "./protocolNegativeControlConfig";
