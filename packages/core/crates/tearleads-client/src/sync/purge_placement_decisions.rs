//! Pure, zero-allocation security-precondition predicates for permanent
//! deletion placement checks (`tearleads-engine`'s `sync::purge_placement`).
//!
//! Permanent deletion must fail closed whenever the signed folder path no
//! longer matches the user's selected subtree root/parent or signed Trash
//! container, whenever a document has moved outside the selection (or into
//! Recovery), or whenever a cached projection could hide a subfolder restored
//! out of Trash.

/// Whether a verified signed container path satisfies the selected subtree
/// root/parent and enclosing Trash constraints.
#[must_use]
#[allow(clippy::fn_params_excessive_bools)]
pub const fn purge_placement_path_holds(
    expects_root: bool,
    root_matches: bool,
    expects_trash: bool,
    trash_matches: bool,
) -> bool {
    (!expects_root || root_matches) && (!expects_trash || trash_matches)
}

/// Whether a document whose current local shown folders are summarized by
/// `(current_folders_empty, all_current_in_expected)` is still wholly inside
/// the user's permanent-deletion selection.
///
/// A document shown nowhere locally (such as one in Recovery) or linked to any
/// folder outside the selection must be kept, never purged.
#[must_use]
pub const fn document_remains_in_purge_selection(
    current_folders_empty: bool,
    all_current_in_expected: bool,
) -> bool {
    !current_folders_empty && all_current_in_expected
}

/// Closed decision for checking whether a folder still belongs to a permanent
/// deletion selection before touching unsent documents inside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FolderPurgeHoldCheck {
    /// Fail closed: the folder is gone locally or is an unsent non-root folder
    /// whose nearest sent ancestor was not verified.
    Refuse,
    /// The selected root folder itself was never sent to the server, so it has
    /// no remote signed path and remains in its local selection.
    AllowUnsentRoot,
    /// The folder was sent to the server and must be verified against a fresh
    /// signed container projection.
    VerifySignedProjection,
}

/// Decides how `holds_folder` verifies a folder based on whether this device
/// still has a row for it (`was_sent`) and whether it is the selected root.
#[must_use]
pub const fn decide_folder_purge_hold(
    was_sent: Option<bool>,
    is_selected_root: bool,
) -> FolderPurgeHoldCheck {
    match was_sent {
        None => FolderPurgeHoldCheck::Refuse,
        Some(false) => {
            if is_selected_root {
                FolderPurgeHoldCheck::AllowUnsentRoot
            } else {
                FolderPurgeHoldCheck::Refuse
            }
        }
        Some(true) => FolderPurgeHoldCheck::VerifySignedProjection,
    }
}

/// Closed verification plan for checking whether the selected folder root still
/// sits inside its signed Trash container before deleting folders below it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootTrashCheckPlan {
    /// No subtree root or no enclosing Trash constraint applies.
    NoTrashConstraint,
    /// The selected root IS the Trash itself (which never moves) and a locally
    /// cached signed projection is available.
    UseCachedTrashProjection,
    /// Must fetch and verify a live signed projection for the root folder
    /// because a non-Trash folder inside Trash may have been restored since it
    /// was cached.
    FetchAndVerifyRoot,
}

/// Decides whether `root_is_in_signed_trash` may reuse a cached signed
/// projection or must fetch a live signed projection from the server.
#[must_use]
#[allow(clippy::fn_params_excessive_bools)]
pub const fn decide_root_trash_check(
    has_root: bool,
    has_trash: bool,
    root_is_trash: bool,
    has_cached_projection: bool,
) -> RootTrashCheckPlan {
    if !has_root || !has_trash {
        return RootTrashCheckPlan::NoTrashConstraint;
    }
    if root_is_trash && has_cached_projection {
        RootTrashCheckPlan::UseCachedTrashProjection
    } else {
        RootTrashCheckPlan::FetchAndVerifyRoot
    }
}
