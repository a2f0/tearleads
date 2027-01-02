//! Closed user-facing sync attention categories and refusal codes.

tearleads_core::closed_names! {
    /// Closed 5-category attention taxonomy for UI and persistence rollups.
    SyncAttentionCategory {
        /// Temporary external prerequisite that auto-recovers.
        Waiting => "waiting",
        /// Permission revoked, parent detached, or remotely purged.
        AccessLost => "access-lost",
        /// Hard structural, size, or epoch bound reached.
        LimitExceeded => "limit-exceeded",
        /// Conflict exhaustion, verification refusal, or server rejection.
        SyncProblem => "sync-problem",
        /// Informational lifecycle state.
        Lifecycle => "lifecycle",
    }
}

impl SyncAttentionCategory {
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

tearleads_core::closed_names! {
    /// Closed 30-code sync refusal taxonomy shared across SDK, persistence, and UI.
    SyncRefusalCode {
        /// Waiting for parent container listing.
        AwaitingParentListing => "awaiting_parent_listing",
        /// System container slot already claimed.
        SlotTaken => "slot_taken",
        /// Parent container is not synced yet.
        ParentNotSynced => "parent_not_synced",
        /// The move of a folder above was refused. Never stored: it is derived when
        /// pending writes are listed, so it ends with the move.
        FolderMoveRefused => "folder_move_refused",
        /// Organization billing is paused (HTTP 402).
        #[cfg(feature = "billing")]
        BillingPaused => "billing_paused",
        /// Organization requires two-factor authentication (HTTP 403).
        TwoFactorRequired => "two_factor_required",
        /// Write permission denied.
        WriteAccessDenied => "write_access_denied",
        /// Move permission denied.
        MoveAccessDenied => "move_access_denied",
        /// Local parent container missing.
        MissingLocalContainer => "missing_local_container",
        /// Move partially applied across containers.
        MovePartiallyApplied => "move_partially_applied",
        /// Remote organization/document was purged.
        RemotelyPurged => "remotely_purged",
        /// Sync request payload exceeded limit.
        RequestTooLarge => "request_too_large",
        /// Container nesting path exceeded depth limit.
        PathTooDeep => "path_too_deep",
        /// Folder move would create a container hierarchy cycle.
        ContainerCycle => "container_cycle",
        /// Carried container rekey limit reached.
        CarriedRekeyLimitReached => "carried_rekey_limit_reached",
        /// Target container deleted.
        DestinationDeleted => "destination_deleted",
        /// Key epoch ceiling reached.
        KeyEpochLimit => "key_epoch_limit",
        /// Conflict rekey attempts exhausted.
        RekeyAttemptsExhausted => "rekey_attempts_exhausted",
        /// Terminal peer ownership refusal.
        PeerOwnershipTerminal => "peer_ownership_terminal",
        /// Inaccessible intermediate ancestor repair refusal.
        AncestorRepairInaccessible => "ancestor_repair_inaccessible",
        /// Server/client revalidation refused.
        RevalidationRefused => "revalidation_refused",
        /// Incoming update failed verification and was quarantined.
        IncomingUpdateQuarantined => "incoming_update_quarantined",
        /// Foreign container create conflict.
        ForeignContainerCreate => "foreign_container_create",
        /// Foreign document create conflict.
        ForeignDocumentCreate => "foreign_document_create",
        /// Folder lost the system role it was chosen by.
        FolderRoleRefuted => "folder_role_refuted",
        /// Folder's verified signed path differs from where unsent work was written.
        FolderPlaceChanged => "folder_place_changed",
        /// Attachment upload failed.
        AttachmentUploadFailed => "attachment_upload_failed",
        /// Committed attachment blob's encrypted bytes are missing from object storage.
        BlobBytesMissing => "blob_bytes_missing",
        /// Uncoded HTTP 404 from remote server.
        RemoteNotFoundUncoded => "remote_not_found_uncoded",
        /// Generic server rejection fallback.
        ServerRejected => "server_rejected",
    }
}

impl SyncRefusalCode {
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
