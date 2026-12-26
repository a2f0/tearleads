//! Closed user-facing sync attention categories and refusal codes.

/// Closed 5-category attention taxonomy for UI and persistence rollups.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SyncAttentionCategory {
    /// Temporary external prerequisite that auto-recovers.
    Waiting,
    /// Permission revoked, parent detached, or remotely purged.
    AccessLost,
    /// Hard structural, size, or epoch bound reached.
    LimitExceeded,
    /// Conflict exhaustion, verification refusal, or server rejection.
    SyncProblem,
    /// Informational lifecycle state.
    Lifecycle,
}

impl SyncAttentionCategory {
    /// Canonical wire/UI string spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::AccessLost => "access-lost",
            Self::LimitExceeded => "limit-exceeded",
            Self::SyncProblem => "sync-problem",
            Self::Lifecycle => "lifecycle",
        }
    }

    /// Precedence rank when rolling up multiple refusals (lower rank wins).
    #[must_use]
    pub const fn priority(self) -> u32 {
        match self {
            Self::SyncProblem => 0,
            Self::AccessLost => 1,
            Self::LimitExceeded => 2,
            Self::Waiting => 3,
            Self::Lifecycle => 4,
        }
    }
}

/// Closed 30-code sync refusal taxonomy shared across SDK, persistence, and UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SyncRefusalCode {
    /// Waiting for parent container listing.
    AwaitingParentListing,
    /// System container slot already claimed.
    SlotTaken,
    /// Parent container is not synced yet.
    ParentNotSynced,
    /// The move of a folder above was refused. Never stored: it is derived when
    /// pending writes are listed, so it ends with the move.
    FolderMoveRefused,
    /// Organization billing is paused (HTTP 402).
    #[cfg(feature = "billing")]
    BillingPaused,
    /// Organization requires two-factor authentication (HTTP 403).
    TwoFactorRequired,
    /// Write permission denied.
    WriteAccessDenied,
    /// Move permission denied.
    MoveAccessDenied,
    /// Local parent container missing.
    MissingLocalContainer,
    /// Move partially applied across containers.
    MovePartiallyApplied,
    /// Remote organization/document was purged.
    RemotelyPurged,
    /// Sync request payload exceeded limit.
    RequestTooLarge,
    /// Container nesting path exceeded depth limit.
    PathTooDeep,
    /// Folder move would create a container hierarchy cycle.
    ContainerCycle,
    /// Carried container rekey limit reached.
    CarriedRekeyLimitReached,
    /// Target container deleted.
    DestinationDeleted,
    /// Key epoch ceiling reached.
    KeyEpochLimit,
    /// Conflict rekey attempts exhausted.
    RekeyAttemptsExhausted,
    /// Terminal peer ownership refusal.
    PeerOwnershipTerminal,
    /// Inaccessible intermediate ancestor repair refusal.
    AncestorRepairInaccessible,
    /// Server/client revalidation refused.
    RevalidationRefused,
    /// Incoming update failed verification and was quarantined.
    IncomingUpdateQuarantined,
    /// Foreign container create conflict.
    ForeignContainerCreate,
    /// Foreign document create conflict.
    ForeignDocumentCreate,
    /// Folder lost the system role it was chosen by.
    FolderRoleRefuted,
    /// Folder's verified signed path differs from where unsent work was written.
    FolderPlaceChanged,
    /// Attachment upload failed.
    AttachmentUploadFailed,
    /// Committed attachment blob's encrypted bytes are missing from object storage.
    BlobBytesMissing,
    /// Uncoded HTTP 404 from remote server.
    RemoteNotFoundUncoded,
    /// Generic server rejection fallback.
    ServerRejected,
}

impl SyncRefusalCode {
    /// Parses a wire/storage refusal code string.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "awaiting_parent_listing" => Some(Self::AwaitingParentListing),
            "slot_taken" => Some(Self::SlotTaken),
            "parent_not_synced" => Some(Self::ParentNotSynced),
            "folder_move_refused" => Some(Self::FolderMoveRefused),
            #[cfg(feature = "billing")]
            "billing_paused" => Some(Self::BillingPaused),
            "two_factor_required" => Some(Self::TwoFactorRequired),
            "write_access_denied" => Some(Self::WriteAccessDenied),
            "move_access_denied" => Some(Self::MoveAccessDenied),
            "missing_local_container" => Some(Self::MissingLocalContainer),
            "move_partially_applied" => Some(Self::MovePartiallyApplied),
            "remotely_purged" => Some(Self::RemotelyPurged),
            "request_too_large" => Some(Self::RequestTooLarge),
            "path_too_deep" => Some(Self::PathTooDeep),
            "container_cycle" => Some(Self::ContainerCycle),
            "carried_rekey_limit_reached" => Some(Self::CarriedRekeyLimitReached),
            "destination_deleted" => Some(Self::DestinationDeleted),
            "key_epoch_limit" => Some(Self::KeyEpochLimit),
            "rekey_attempts_exhausted" => Some(Self::RekeyAttemptsExhausted),
            "peer_ownership_terminal" => Some(Self::PeerOwnershipTerminal),
            "ancestor_repair_inaccessible" => Some(Self::AncestorRepairInaccessible),
            "revalidation_refused" => Some(Self::RevalidationRefused),
            "incoming_update_quarantined" => Some(Self::IncomingUpdateQuarantined),
            "foreign_container_create" => Some(Self::ForeignContainerCreate),
            "foreign_document_create" => Some(Self::ForeignDocumentCreate),
            "folder_role_refuted" => Some(Self::FolderRoleRefuted),
            "folder_place_changed" => Some(Self::FolderPlaceChanged),
            "attachment_upload_failed" => Some(Self::AttachmentUploadFailed),
            "blob_bytes_missing" => Some(Self::BlobBytesMissing),
            "remote_not_found_uncoded" => Some(Self::RemoteNotFoundUncoded),
            "server_rejected" => Some(Self::ServerRejected),
            _ => None,
        }
    }

    /// Canonical wire string spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AwaitingParentListing => "awaiting_parent_listing",
            Self::SlotTaken => "slot_taken",
            Self::ParentNotSynced => "parent_not_synced",
            Self::FolderMoveRefused => "folder_move_refused",
            #[cfg(feature = "billing")]
            Self::BillingPaused => "billing_paused",
            Self::TwoFactorRequired => "two_factor_required",
            Self::WriteAccessDenied => "write_access_denied",
            Self::MoveAccessDenied => "move_access_denied",
            Self::MissingLocalContainer => "missing_local_container",
            Self::MovePartiallyApplied => "move_partially_applied",
            Self::RemotelyPurged => "remotely_purged",
            Self::RequestTooLarge => "request_too_large",
            Self::PathTooDeep => "path_too_deep",
            Self::ContainerCycle => "container_cycle",
            Self::CarriedRekeyLimitReached => "carried_rekey_limit_reached",
            Self::DestinationDeleted => "destination_deleted",
            Self::KeyEpochLimit => "key_epoch_limit",
            Self::RekeyAttemptsExhausted => "rekey_attempts_exhausted",
            Self::PeerOwnershipTerminal => "peer_ownership_terminal",
            Self::AncestorRepairInaccessible => "ancestor_repair_inaccessible",
            Self::RevalidationRefused => "revalidation_refused",
            Self::IncomingUpdateQuarantined => "incoming_update_quarantined",
            Self::ForeignContainerCreate => "foreign_container_create",
            Self::ForeignDocumentCreate => "foreign_document_create",
            Self::FolderRoleRefuted => "folder_role_refuted",
            Self::FolderPlaceChanged => "folder_place_changed",
            Self::AttachmentUploadFailed => "attachment_upload_failed",
            Self::BlobBytesMissing => "blob_bytes_missing",
            Self::RemoteNotFoundUncoded => "remote_not_found_uncoded",
            Self::ServerRejected => "server_rejected",
        }
    }

    /// Maps this refusal code to its headline [`SyncAttentionCategory`].
    #[must_use]
    pub const fn category(self) -> SyncAttentionCategory {
        match self {
            #[cfg(feature = "billing")]
            Self::BillingPaused => SyncAttentionCategory::Waiting,
            Self::AwaitingParentListing
            | Self::SlotTaken
            | Self::ParentNotSynced
            | Self::FolderMoveRefused
            | Self::TwoFactorRequired => SyncAttentionCategory::Waiting,
            Self::WriteAccessDenied
            | Self::MoveAccessDenied
            | Self::MissingLocalContainer
            | Self::MovePartiallyApplied
            | Self::RemotelyPurged => SyncAttentionCategory::AccessLost,
            Self::RequestTooLarge
            | Self::PathTooDeep
            | Self::ContainerCycle
            | Self::CarriedRekeyLimitReached
            | Self::DestinationDeleted
            | Self::KeyEpochLimit => SyncAttentionCategory::LimitExceeded,
            Self::RekeyAttemptsExhausted
            | Self::PeerOwnershipTerminal
            | Self::AncestorRepairInaccessible
            | Self::RevalidationRefused
            | Self::IncomingUpdateQuarantined
            | Self::ForeignContainerCreate
            | Self::ForeignDocumentCreate
            | Self::FolderRoleRefuted
            | Self::FolderPlaceChanged
            | Self::AttachmentUploadFailed
            | Self::BlobBytesMissing
            | Self::RemoteNotFoundUncoded
            | Self::ServerRejected => SyncAttentionCategory::SyncProblem,
        }
    }
}

/// Selects the highest-precedence refusal code (lowest category priority),
/// preserving first-seen order on ties.
#[must_use]
pub fn pick_primary_sync_refusal_code<'a>(
    codes: impl IntoIterator<Item = &'a str>,
) -> Option<SyncRefusalCode> {
    let mut chosen: Option<SyncRefusalCode> = None;
    let mut chosen_priority = u32::MAX;
    for raw in codes {
        let Some(code) = SyncRefusalCode::parse(raw) else {
            continue;
        };
        let priority = code.category().priority();
        if priority < chosen_priority {
            chosen = Some(code);
            chosen_priority = priority;
        }
    }
    chosen
}

/// Maps a structured HTTP/workflow failure into the closed [`SyncRefusalCode`]
/// taxonomy.
#[must_use]
pub fn classify_sync_submit_refusal(
    status: Option<i32>,
    code: Option<&str>,
    message: &str,
) -> SyncRefusalCode {
    #[cfg(feature = "billing")]
    if status == Some(402) {
        return SyncRefusalCode::BillingPaused;
    }
    if status == Some(403) && code == Some("organization_two_factor_required") {
        return SyncRefusalCode::TwoFactorRequired;
    }
    if matches!(
        code,
        Some("document_ancestor_repair_inaccessible" | "document_ancestor_repair_refused")
    ) {
        return SyncRefusalCode::AncestorRepairInaccessible;
    }
    if status == Some(403) || code == Some("unauthorized") {
        return SyncRefusalCode::WriteAccessDenied;
    }
    match code {
        Some("document_sync_request_too_large") => return SyncRefusalCode::RequestTooLarge,
        Some("container_path_too_deep") => return SyncRefusalCode::PathTooDeep,
        Some("container_cycle") => return SyncRefusalCode::ContainerCycle,
        Some("container_carried_rekey_limit_reached") => {
            return SyncRefusalCode::CarriedRekeyLimitReached;
        }
        Some("document_sync_rekey_exhausted") => return SyncRefusalCode::RekeyAttemptsExhausted,
        Some("document_sync_peer_owned" | "document_sync_dependency_uncommitted") => {
            return SyncRefusalCode::PeerOwnershipTerminal;
        }
        Some("container_not_found" | "container_unavailable") => {
            return SyncRefusalCode::DestinationDeleted;
        }
        Some("document_missing_local_container") => {
            return SyncRefusalCode::MissingLocalContainer;
        }
        Some("blob_bytes_missing") => return SyncRefusalCode::BlobBytesMissing,
        _ => {}
    }
    if status == Some(404) {
        return SyncRefusalCode::RemoteNotFoundUncoded;
    }
    if message.contains("MAX_DOCUMENT_CONTENT_KEY_EPOCH")
        || message.contains("MAX_CONTAINER_KEY_EPOCH")
    {
        return SyncRefusalCode::KeyEpochLimit;
    }
    SyncRefusalCode::ServerRejected
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_highest_precedence_refusal_and_classifies_http_failures() {
        #[cfg(feature = "billing")]
        {
            assert_eq!(
                pick_primary_sync_refusal_code([
                    "billing_paused",
                    "write_access_denied",
                    "rekey_attempts_exhausted",
                ]),
                Some(SyncRefusalCode::RekeyAttemptsExhausted)
            );
            assert_eq!(
                classify_sync_submit_refusal(Some(402), None, "payment required"),
                SyncRefusalCode::BillingPaused
            );
        }
        #[cfg(not(feature = "billing"))]
        {
            assert_eq!(SyncRefusalCode::parse("billing_paused"), None);
            assert_eq!(
                pick_primary_sync_refusal_code([
                    "billing_paused",
                    "write_access_denied",
                    "rekey_attempts_exhausted",
                ]),
                Some(SyncRefusalCode::RekeyAttemptsExhausted)
            );
            assert_eq!(
                classify_sync_submit_refusal(Some(402), None, "payment required"),
                SyncRefusalCode::ServerRejected
            );
        }
        assert_eq!(
            classify_sync_submit_refusal(
                Some(403),
                Some("organization_two_factor_required"),
                "2fa"
            ),
            SyncRefusalCode::TwoFactorRequired
        );
        assert_eq!(
            classify_sync_submit_refusal(Some(400), None, "hit MAX_CONTAINER_KEY_EPOCH bound"),
            SyncRefusalCode::KeyEpochLimit
        );
        assert_eq!(
            SyncRefusalCode::parse("container_cycle"),
            Some(SyncRefusalCode::ContainerCycle)
        );
        assert_eq!(
            classify_sync_submit_refusal(Some(409), Some("container_cycle"), ""),
            SyncRefusalCode::ContainerCycle
        );
        assert_eq!(
            SyncRefusalCode::parse("foreign_document_create"),
            Some(SyncRefusalCode::ForeignDocumentCreate)
        );
        assert_eq!(
            SyncRefusalCode::ForeignDocumentCreate.as_str(),
            "foreign_document_create"
        );
        assert_eq!(
            SyncRefusalCode::ForeignDocumentCreate.category(),
            SyncAttentionCategory::SyncProblem
        );
        assert_eq!(
            (
                SyncRefusalCode::parse("folder_place_changed"),
                SyncRefusalCode::FolderPlaceChanged.as_str(),
                SyncRefusalCode::FolderPlaceChanged.category(),
            ),
            (
                Some(SyncRefusalCode::FolderPlaceChanged),
                "folder_place_changed",
                SyncAttentionCategory::SyncProblem,
            )
        );
        assert_eq!(
            (
                SyncRefusalCode::parse("blob_bytes_missing"),
                SyncRefusalCode::BlobBytesMissing.as_str(),
                SyncRefusalCode::BlobBytesMissing.category(),
                classify_sync_submit_refusal(Some(409), Some("blob_bytes_missing"), ""),
            ),
            (
                Some(SyncRefusalCode::BlobBytesMissing),
                "blob_bytes_missing",
                SyncAttentionCategory::SyncProblem,
                SyncRefusalCode::BlobBytesMissing,
            )
        );
        assert_eq!(
            classify_sync_submit_refusal(Some(404), None, "not found"),
            SyncRefusalCode::RemoteNotFoundUncoded
        );
    }
}
