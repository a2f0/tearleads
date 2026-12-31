import { ACKNOWLEDGEMENT_NEGATIVE_CONTROLS } from "./negative-controls/protocolAcknowledgementNegativeControls";
import { ANCESTOR_RECOVERY_NEGATIVE_CONTROLS } from "./negative-controls/protocolAncestorRecoveryNegativeControls";
import { ATTACHMENT_ACCESS_NEGATIVE_CONTROLS } from "./negative-controls/protocolAttachmentAccessNegativeControls";
import { ATTACHMENT_NEGATIVE_CONTROLS } from "./negative-controls/protocolAttachmentNegativeControls";
import { CONTACT_PROFILE_NEGATIVE_CONTROLS } from "./negative-controls/protocolContactProfileNegativeControls";
import { CONTAINER_ADOPTION_NEGATIVE_CONTROLS } from "./negative-controls/protocolContainerAdoptionNegativeControls";
import { CONTAINER_CLOCK_NEGATIVE_CONTROLS } from "./negative-controls/protocolContainerClockNegativeControls";
import { CONTAINER_DEPTH_NEGATIVE_CONTROLS } from "./negative-controls/protocolContainerDepthNegativeControls";
import { CONTAINER_GRANT_SCOPE_NEGATIVE_CONTROLS } from "./negative-controls/protocolContainerGrantScopeNegativeControls";
import { CONTAINER_INTEREST_NEGATIVE_CONTROLS } from "./negative-controls/protocolContainerInterestNegativeControls";
import { CONTAINER_MOVE_REPLAY_NEGATIVE_CONTROLS } from "./negative-controls/protocolContainerMoveReplayNegativeControls";
import { CONTENT_KEY_COMMITMENT_NEGATIVE_CONTROLS } from "./negative-controls/protocolContentKeyCommitmentNegativeControls";
import { CONTENT_WRITE_NEGATIVE_CONTROLS } from "./negative-controls/protocolContentWriteNegativeControls";
import { DEFERRED_TAIL_NEGATIVE_CONTROLS } from "./negative-controls/protocolDeferredTailNegativeControls";
import { DIRECT_GRANT_KEY_CURRENCY_NEGATIVE_CONTROLS } from "./negative-controls/protocolDirectGrantKeyCurrencyNegativeControls";
import { DISCOVERY_LANE_NEGATIVE_CONTROLS } from "./negative-controls/protocolDiscoveryLaneNegativeControls";
import { DOCUMENT_ADOPTION_NEGATIVE_CONTROLS } from "./negative-controls/protocolDocumentAdoptionNegativeControls";
import { DOCUMENT_KEYRING_NEGATIVE_CONTROLS } from "./negative-controls/protocolDocumentKeyringNegativeControls";
import { DOCUMENT_LISTING_NEGATIVE_CONTROLS } from "./negative-controls/protocolDocumentListingNegativeControls";
import { DOCUMENT_MOVE_NEGATIVE_CONTROLS } from "./negative-controls/protocolDocumentMoveNegativeControls";
import { GROUP_GRANT_REVOCATION_NEGATIVE_CONTROLS } from "./negative-controls/protocolGroupGrantRevocationNegativeControls";
import { HISTORICAL_POLICY_NEGATIVE_CONTROLS } from "./negative-controls/protocolHistoricalPolicyNegativeControls";
import { HISTORY_NEGATIVE_CONTROLS } from "./negative-controls/protocolHistoryNegativeControls";
import { MEMBER_IDENTITY_NEGATIVE_CONTROLS } from "./negative-controls/protocolMemberIdentityNegativeControls";
import { MEMBERSHIP_REVISION_NEGATIVE_CONTROLS } from "./negative-controls/protocolMembershipRevisionNegativeControls";
import { METADATA_LISTING_NEGATIVE_CONTROLS } from "./negative-controls/protocolMetadataListingNegativeControls";
import { modelNegativeControls } from "./negative-controls/protocolNegativeControlConfig";
import type { NegativeControl } from "./negative-controls/protocolNegativeControlTypes";
import { NO_BRICK_NEGATIVE_CONTROLS } from "./negative-controls/protocolNoBrickNegativeControls";
import { ORGANIZATION_DIRECTORY_KEY_NEGATIVE_CONTROLS } from "./negative-controls/protocolOrganizationDirectoryKeyNegativeControls";
import { OUTGOING_QUEUE_MERGE_NEGATIVE_CONTROLS } from "./negative-controls/protocolOutgoingQueueMergeNegativeControls";
import { PEER_OWNERSHIP_NEGATIVE_CONTROLS } from "./negative-controls/protocolPeerOwnershipNegativeControls";
import { PENDING_BLOB_DELETION_VISIBILITY_NEGATIVE_CONTROLS } from "./negative-controls/protocolPendingBlobDeletionVisibilityNegativeControls";
import { PURGE_SCOPE_NEGATIVE_CONTROLS } from "./negative-controls/protocolPurgeScopeNegativeControls";
import { READ_MODEL_STAMP_NEGATIVE_CONTROLS } from "./negative-controls/protocolReadModelStampNegativeControls";
import { RECOVERY_NEGATIVE_CONTROLS } from "./negative-controls/protocolRecoveryNegativeControls";
import { RESTART_PROBE_NEGATIVE_CONTROLS } from "./negative-controls/protocolRestartProbeNegativeControls";
import { ROOT_ACCESS_PROPAGATION_NEGATIVE_CONTROLS } from "./negative-controls/protocolRootAccessPropagationNegativeControls";
import { SESSION_RETRY_NEGATIVE_CONTROLS } from "./negative-controls/protocolSessionRetryNegativeControls";
import { SIGNED_CONTAINER_DELETION_NEGATIVE_CONTROLS } from "./negative-controls/protocolSignedContainerDeletionNegativeControls";
import { STAGED_CARRIED_REKEYS_NEGATIVE_CONTROLS } from "./negative-controls/protocolStagedCarriedRekeysNegativeControls";
import { STAGE_PROMOTION_NEGATIVE_CONTROLS } from "./negative-controls/protocolStagePromotionNegativeControls";
import { SYNC_HTTP_SLOT_NEGATIVE_CONTROLS } from "./negative-controls/protocolSyncHttpSlotNegativeControls";
import { SYNC_LANE_NEGATIVE_CONTROLS } from "./negative-controls/protocolSyncLaneNegativeControls";
import { SYSTEM_DESTINATION_NEGATIVE_CONTROLS } from "./negative-controls/protocolSystemDestinationNegativeControls";
import { SYSTEM_SLOT_FOLD_NEGATIVE_CONTROLS } from "./negative-controls/protocolSystemSlotFoldNegativeControls";
import { SYSTEM_SLOT_VERSIONS_NEGATIVE_CONTROLS } from "./negative-controls/protocolSystemSlotVersionsNegativeControls";
import { TERMINAL_ANCHOR_NEGATIVE_CONTROLS } from "./negative-controls/protocolTerminalAnchorNegativeControls";
import { TOMBSTONE_NEGATIVE_CONTROLS } from "./negative-controls/protocolTombstoneNegativeControls";
import { TRASH_PURGE_PLACEMENT_NEGATIVE_CONTROLS } from "./negative-controls/protocolTrashPurgePlacementNegativeControls";
import { TYPED_PLACE_CONSENT_NEGATIVE_CONTROLS } from "./negative-controls/protocolTypedPlaceConsentNegativeControls";
import { USER_DEVICE_CHAIN_NEGATIVE_CONTROLS } from "./negative-controls/protocolUserDeviceChainNegativeControls";
import { VOID_UPDATE_NEGATIVE_CONTROLS } from "./negative-controls/protocolVoidUpdateNegativeControls";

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
  ...STAGED_CARRIED_REKEYS_NEGATIVE_CONTROLS,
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
  ...PENDING_BLOB_DELETION_VISIBILITY_NEGATIVE_CONTROLS,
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
  ...modelNegativeControls(
    "formal/tla/local-trust/authoring/QueuedDocumentCreate",
    `
    purged-queue-starts-remote-create | CheckDurableRow=FALSE | PurgedQueueDoesNotStart | A queued in-memory store must not begin remote creation after its durable document row was purged.
    purged-queue-clears-replacement | CheckCurrentGeneration=FALSE | ReplacementStoreSurvives | A missing-row read from an obsolete generation must not clear a replacement store.
    unacknowledged-create-seed-settles | RequireSeedAcknowledgement=FALSE | SettledSeedIsCommitted | A create acknowledgement that does not name the seed (a plain fallback) must not settle the queued row (#2585).
    adopted-create-drops-seed | KeepSeedOnAdoption=FALSE | SettledSeedIsCommitted | Adopting a create whose response was lost must keep the seed queued: the lost attempt may have been the plain fallback (#2585).
    planned-id-hint-dropped-before-create-response | KeepPlannedIdHints=FALSE | PeerEditIsPulled | A peer edit hinted before the create response installs the document id must still mark the store pending: the seeded create skips its pull (#2585).
    seeded-create-clears-post-submit-signal | ClearOnlyConsumedSignal=FALSE | PeerEditIsPulled | Settling a seed may answer only the signal its pass consumed before submission; a later peer hint must still lead to a pull (#2585).
    bind-carry-settles-on-plain-bind | RequireCarryAcknowledgement=FALSE | SettledSeedIsCommitted | A refused carry falls back to a plain bind whose acknowledgement names no update; settling the row on it strands content the server never received (#2726).
    bind-carry-row-syncs-before-bind | SyncWaitsForBind=FALSE | CarriedContentNamesBoundAttachment | A deferred first update synced before its attachment's bind lands publishes content naming an attachment the server has not bound (#2726).
    bind-carry-commits-outside-bind | CarryCommitsWithBinding=FALSE | CarriedContentNamesBoundAttachment | The carried update must commit in the bind's transaction after the binding row; committed on its own, a refused bind leaves it naming an unbound attachment (#2726).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/UnacknowledgedInput",
    `
    host-restore-binds-a-switched-identity | CheckRestoreIdentity=FALSE | HostRestoresKeepIdentity | An async host restore can finish after the SDK changes identity but before React cancels the old effect (#2266).
    discovery-replaces-pending-links | DeferLinkDiscovery=FALSE | PendingLinksKeepIntent | Deferring the document row is insufficient if discovery still replaces its pending container links (#2266).
    `,
  ),
  {
    id: "container-metadata-without-owner-scope",
    module: "formal/tla/container-keying/ContainerDeletion.tla",
    config: "formal/tla/container-keying/ContainerDeletion.cfg",
    constants: { CheckMetadataScope: "FALSE" },
    expect: { kind: "invariant", name: "MetadataStaysWithOwner" },
    why: "A live reserved metadata ID must not be created under an unrelated container whose content would disappear on metadata teardown (#2266).",
  },
  ...modelNegativeControls(
    "formal/tla/local-trust/OrganizationScope",
    `
    directory-scope | RequireDirectoryScope=FALSE | CachedGroupsHaveSignedScope | A signed directory from another organization cannot bind a group to the requested scope (#2266).
    directory-head | RequireDirectoryHead=FALSE | CachedGroupsHaveSignedScope | The group chain must contain the head authenticated by the signed organization directory (#2266).
    directory-historical-reference | RequireReferenceCurrent=TRUE | HistoricalReferencesRemainCacheable | A current directory head also authenticates its verified predecessors; exact reference currency bricks historical key recovery (#2266).
    container-parent-scope | RequireParentScope=FALSE | ParentEdgesStayInOrganization | A writable parent in another organization cannot authorize container creation or movement (#2266).
    `,
  ),
  ...SYSTEM_DESTINATION_NEGATIVE_CONTROLS,
  ...SYSTEM_SLOT_FOLD_NEGATIVE_CONTROLS,
  ...SYSTEM_SLOT_VERSIONS_NEGATIVE_CONTROLS,
  ...TERMINAL_ANCHOR_NEGATIVE_CONTROLS,
  ...modelNegativeControls(
    "formal/tla/container-keying/ContainerDeletion",
    `
    container-delete-without-live-row-check | CheckLiveContainer=FALSE | LinkedDocumentsHaveLiveContainer | A retained signed head is insufficient to authorize a new document in a deleted container (#2266).
    container-delete-without-shared-lock | SerializeDeletion=FALSE | LinkedDocumentsHaveLiveContainer | Deletion can pass its emptiness check while an authorized document create is uncommitted.
    container-delete-releases-metadata-id | PreserveMetadataReservation=FALSE | RetiredMetadataIsNeverRecreated | Dropping the metadata reservation allows a new history to reuse a retired document ID (#2266).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/UnacknowledgedInput",
    `
    discovery-adopts-pending-create | DeferDiscoveryAdoption=FALSE | AdoptionHasVerifiedScope | An unsigned listing can stamp a pending create and redirect its queued edits (#2266).
    login-rebinds-acknowledged-identity | EnforceLoginBinding=FALSE | action:AcknowledgmentsNeverChange | A dishonest auth response rebinds a previously acknowledged signing identity to another user ID (#2266).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/identity/DurableIdentityBinding",
    `
    reboot-rebinds-durable-signing-identity | CheckReverseBinding=FALSE | SigningFingerprintsHaveOneUser | A fresh session accepts a second user for an already pinned signing fingerprint after losing volatile acknowledgments (#2329).
    org-observed-rebinds-signing-fingerprint | CheckReverseBinding=FALSE | OrgObservedFingerprintsHaveOneUser | An organization-observed pin must not bind a signing fingerprint already held by another user in the same trust domain (#4527).
    login-replaces-pinned-identity | CheckPinCompare=FALSE | action:PinsNeverChange | A login presenting another signing key for a pinned user must not replace the pin.
    admission-accepts-observed-pin | CheckAdmissionProvenance=FALSE | AdmittedUsersAreLinked | Admission must not accept a pin observed from the server in place of an identity link (#2695).
    observed-lowers-linked-pin | RaiseProvenanceOnly=FALSE | action:ProvenanceOnlyRises | A later server answer must not demote a linked or self pin to observed (#2695).
    unverified-warmup-pins-org-identity | HoldBeforeVerify=FALSE | OrgObservedPinsAreVerified | Warmup must hold fetched identities until verified before pinning (#4527).
    `,
  ),
  {
    id: "login-finishes-under-switched-identity",
    module: "formal/tla/local-trust/UnacknowledgedInput.tla",
    config: "formal/tla/local-trust/UnacknowledgedInput.cfg",
    constants: { CheckLoginIdentity: "FALSE" },
    expect: { kind: "invariant", name: "LoginsKeepIdentity" },
    why: "A login that finishes after the device switched identity must not acknowledge its user for the new identity.",
  },
  ...modelNegativeControls(
    "formal/tla/container-keying/PrincipalReferenceProgress",
    `
    deleted-container-grant-blocks-policy | FilterDeletedGrants=FALSE | DeletedGrantsDoNotBlockProgress | A deleted container retains its signed grant but must not block group rotation (#2365 finding 4).
    container-grant-selects-old-group-key | EnforceCurrent=FALSE | CommittedReferencesAreCurrent | A new grant can select an older group key when only predecessor monotonicity is enforced (#2266).
    container-successor-regresses-group-reference | EnforceProgress=FALSE | action:HeldReferencesNeverRegress | A dishonest server can serve a signed successor that reintroduces an older group reference (#2266).
    `,
  ),
  ...USER_DEVICE_CHAIN_NEGATIVE_CONTROLS,
];

export type { ParsedConfig } from "./negative-controls/protocolNegativeControlConfig";
export {
  parseConfig,
  renderNegativeControlConfig,
  violationPattern,
} from "./negative-controls/protocolNegativeControlConfig";
