//! Sync-refusals fixture specifications and public entrypoints
//! (`seedSyncRefusals*.ts` parity): constructs the exact 16 deterministic local
//! SQLite refusal/recovery fixtures (+1 optional device-local
//! `local_sync_notices` row) and the live remote refusal fixtures (Sync Refusals
//! folder + Guide, Trashed Refusal Note & Folder, and derived read-only
//! collaborator share).

pub use super::refusals_local::seed_sync_refusals_local;
pub use super::refusals_remote::{
    SeedReadOnlyCollaboratorInput, SeedReadOnlyCollaboratorResult,
    SeedSyncRefusalsOwnerRemoteResult, SeedSyncRefusalsRemoteInput,
    seed_read_only_collaborator_refusal_share, seed_sync_refusals_owner_remote,
};

/// Display name for the owner's `"Sync Refusals"` remote folder.
pub const SYNC_REFUSALS_FOLDER_NAME: &str = "Sync Refusals";

/// Display name for the trashed folder fixture.
pub const TRASHED_FOLDER_NAME: &str = "Trashed Refusal Folder";

/// Display name for the collaborator's read-only shared folder fixture.
pub const READ_ONLY_SHARED_FOLDER_NAME: &str = "Read-Only Shared Refusals";

/// Specification of one outbound document refusal fixture (`OUTBOUND_DOCUMENT_REFUSALS`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocumentRefusalSpec {
    /// Deterministic fixture key.
    pub key: &'static str,
    /// `SyncRefusalCode` stored in `documents.sync_failure_code`.
    pub code: &'static str,
    /// Display title.
    pub title: &'static str,
    /// Note body text.
    pub body: &'static str,
    /// Diagnostic `documents.sync_failure_message`.
    pub message: &'static str,
}

/// All 5 outbound document refusal fixtures matching `seedSyncRefusalsSpecs.ts`.
pub const OUTBOUND_DOCUMENT_REFUSALS: &[DocumentRefusalSpec] = &[
    DocumentRefusalSpec {
        key: "write-access-denied",
        code: "write_access_denied",
        title: "Refusal: Write Access Denied",
        body: "Queued offline edit rejected because write access on this folder was revoked (403).",
        message: "Write access was revoked on this folder (403). Save a copy to a writable folder or discard local changes.",
    },
    DocumentRefusalSpec {
        key: "two-factor-required",
        code: "two_factor_required",
        title: "Refusal: Two-Factor Required",
        body: "Queued offline edit waiting until two-factor authentication is completed for this organization.",
        message: "This organization requires two-factor authentication before accepting edits (403).",
    },
    DocumentRefusalSpec {
        key: "request-too-large",
        code: "request_too_large",
        title: "Refusal: Request Too Large",
        body: "Queued edit rejected with HTTP 413 because the encrypted update exceeded the server payload limit.",
        message: "Update payload exceeded the server size limit (413). Split the edit or save a trimmed copy.",
    },
    DocumentRefusalSpec {
        key: "rekey-attempts-exhausted",
        code: "rekey_attempts_exhausted",
        title: "Refusal: Rekey Attempts Exhausted",
        body: "Queued edit paused after repeated update-ID rekey attempts failed following lost acknowledgements.",
        message: "Repeated update ID rekey attempts were exhausted after lost acknowledgements.",
    },
    DocumentRefusalSpec {
        key: "original-writer-offline",
        code: "peer_ownership_terminal",
        title: "Refusal: Original Writer Offline",
        body: "Queued edit builds on another writer's change that a server restore lost. It syncs once that writer's device syncs again; if that device is gone, save a copy.",
        message: "Document peer is owned by another device (409 document_sync_peer_owned).",
    },
];

/// Specification of one refused document move fixture (`REFUSED_DOCUMENT_MOVES`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RefusedMoveSpec {
    /// Deterministic fixture key.
    pub key: &'static str,
    /// `local_intents.failure_code`.
    pub failure_code: &'static str,
    /// Display title.
    pub title: &'static str,
    /// Note body text.
    pub body: &'static str,
    /// Diagnostic `local_intents.last_error`.
    pub last_error: &'static str,
}

/// All 3 refused document move fixtures matching `seedSyncRefusalsSpecs.ts`.
pub const REFUSED_DOCUMENT_MOVES: &[RefusedMoveSpec] = &[
    RefusedMoveSpec {
        key: "move-access-denied",
        failure_code: "move_access_denied",
        title: "Refused Move: Access Denied",
        body: "Move intent denied by the server because the destination folder is read-only or inaccessible.",
        last_error: "Destination folder no longer grants write access for moving this document (403).",
    },
    RefusedMoveSpec {
        key: "move-partially-applied",
        failure_code: "move_partially_applied",
        title: "Refused Move: Partially Applied",
        body: "Move linked the destination folder but unlinking the source folder failed; cancel or retry from Explorer/Outgoing.",
        last_error: "Document was linked to the destination, but unlinking the source folder failed.",
    },
    RefusedMoveSpec {
        key: "move-destination-deleted",
        failure_code: "destination_deleted",
        title: "Refused Move: Destination Deleted",
        body: "Target folder was deleted on the server before this offline move replayed.",
        last_error: "Target folder was deleted on the server before this move could sync.",
    },
];

/// Builds the `"Sync Refusals Guide"` note text matching `buildSyncRefusalsGuideText`.
#[must_use]
pub fn build_sync_refusals_guide_text(
    include_foreign_read_only_share: bool,
    include_local_sync_notice: bool,
    intro_lines: &[&str],
    local_heading: &str,
    footer_lines: Option<&[&str]>,
) -> String {
    let mut lines: Vec<String> = vec!["Sync Refusals Guide".to_owned(), String::new()];
    for line in intro_lines {
        lines.push((*line).to_owned());
    }
    lines.push(String::new());
    lines.push("1. Live remote fixtures (survive full online sync):".to_owned());
    lines.push(
        "   - Trash: Trashed Refusal Note and Trashed Refusal Folder -> Archived Trashed Note."
            .to_owned(),
    );
    if include_foreign_read_only_share {
        lines.push(
            "   - Foreign read-only share: Read-Only Shared Refusals -> Read-Only Shared Spec."
                .to_owned(),
        );
    }
    lines.push(String::new());
    lines.push(local_heading.to_owned());
    lines.push(
        "   - Recovery: Active-org orphan, detached-org orphan, detached retained folder,"
            .to_owned(),
    );
    if include_local_sync_notice {
        lines.push(
            "     detached pending folder move, remotely_purged with preserved offline edits,\n     and a device-local container_move_reverted notice."
                .to_owned(),
        );
    } else {
        lines.push(
            "     detached pending folder move, and remotely_purged with preserved offline edits."
                .to_owned(),
        );
    }
    lines.push(
        "   - Sync Refusals folder: three refused document moves (move_access_denied,".to_owned(),
    );
    lines.push("     move_partially_applied, destination_deleted), empty discardable".to_owned());
    lines.push(
        "     Blocked Folder: Foreign Parent (foreign_container_create), and held".to_owned(),
    );
    lines.push(
        "     Blocked Folder: Path Too Deep (path_too_deep) containing write_access_denied,"
            .to_owned(),
    );
    lines.push(
        "     two_factor_required, request_too_large, rekey_attempts_exhausted, and".to_owned(),
    );
    lines.push(
        "     incoming_update_quarantined (2 voided updates + 1 peer preemption).".to_owned(),
    );
    if let Some(footer) = footer_lines {
        lines.push(String::new());
        for line in footer {
            lines.push((*line).to_owned());
        }
    }
    lines.join("\n")
}

/// Default `"Sync Refusals Guide"` text matching `DEFAULT_SYNC_REFUSALS_GUIDE_TEXT`.
#[must_use]
pub fn default_sync_refusals_guide_text() -> String {
    build_sync_refusals_guide_text(
        true,
        false,
        &[
            "This workspace was seeded with scripts/dev/seedSyncRefusals.sh so you can",
            "inspect every sync refusal, Trash, read-only, and Recovery surface:",
        ],
        "2. Local refusal & recovery fixtures (restored from the .tbu archive; stay inert online):",
        Some(&[
            "Note: local_sync_notices is device-local and omitted from .tbu backups.",
            "To observe a live notice banner, move a deeply nested folder past the depth",
            "limit while online.",
        ]),
    )
}

/// Parameters for [`seed_sync_refusals_local`].
#[derive(Clone)]
pub struct SeedSyncRefusalsLocalInput<'a> {
    /// Owning personal organization ID.
    pub organization_id: &'a str,
    /// Personal root container ID.
    pub root_id: &'a str,
    /// Target folder ID (`"Sync Refusals"` folder, or `root_id` in `--skip-remote` fallback).
    pub target_folder_id: &'a str,
    /// Root signing private key used for deterministic fixture IDs.
    pub signing_private_key: &'a [u8],
    /// Also seed one device-local `local_sync_notices` row (browser direct-DB mode).
    pub include_local_sync_notice: bool,
}

impl std::fmt::Debug for SeedSyncRefusalsLocalInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedSyncRefusalsLocalInput")
            .field("organization_id", &self.organization_id)
            .field("root_id", &self.root_id)
            .field("target_folder_id", &self.target_folder_id)
            .field("include_local_sync_notice", &self.include_local_sync_notice)
            .finish_non_exhaustive()
    }
}

/// Deterministic blocked folder-create container IDs seeded by [`seed_sync_refusals_local`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedContainerCreateIds {
    /// `Blocked Folder: Foreign Parent` (`foreign_container_create`).
    pub foreign_parent: String,
    /// `Blocked Folder: Path Too Deep` (`path_too_deep`).
    pub path_too_deep: String,
}

/// All 11 deterministic document `local_id`s created by [`seed_sync_refusals_local`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefusalDocumentLocalIds {
    /// Active-org orphan note.
    pub active_orphan: String,
    /// Detached-org orphan note.
    pub detached_orphan: String,
    /// Quarantined document (`incoming_update_quarantined` + 2 voids + 1 preemption).
    pub incoming_quarantined: String,
    /// Refused move (`move_access_denied`).
    pub move_access_denied: String,
    /// Refused move (`destination_deleted`).
    pub move_destination_deleted: String,
    /// Refused move (`move_partially_applied`).
    pub move_partially_applied: String,
    /// Outbound refusal (`rekey_attempts_exhausted`).
    pub rekey_exhausted: String,
    /// Terminal refusal (`remotely_purged`) with preserved offline edit.
    pub remotely_purged: String,
    /// Outbound refusal (`request_too_large`).
    pub request_too_large: String,
    /// Outbound refusal (`two_factor_required`).
    pub two_factor_required: String,
    /// Outbound refusal (`write_access_denied`).
    pub write_access_denied: String,
}

/// Structured result of [`seed_sync_refusals_local`] matching `SeedSyncRefusalsLocalResult`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedSyncRefusalsLocalResult {
    /// Blocked folder-create container IDs.
    pub blocked_container_create_ids: BlockedContainerCreateIds,
    /// Deterministic detached organization ID (`detached-former-team-org`).
    pub detached_organization_id: String,
    /// Detached pending folder-move container ID.
    pub detached_pending_folder_move_id: String,
    /// Detached retained folder ID (`dormant_container_metadata`).
    pub detached_retained_folder_id: String,
    /// The `local_id`s of 11 of the 12 seeded documents; the offline original
    /// writer's refused edit is not listed.
    pub document_local_ids: RefusalDocumentLocalIds,
    /// Total fixtures seeded (`16`, or `17` when `include_local_sync_notice` is true).
    pub fixture_count: usize,
    /// Seeded `local_sync_notices` ID when `include_local_sync_notice` is true.
    pub notice_id: Option<String>,
}
