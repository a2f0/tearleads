//! Container mutation wire constants, acknowledgement types, and `409`
//! conflict parsers (`container_descendant_rekeys_required`,
//! `document_sync_descendant_rekeys_required`).

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::REFUTED_FOLDER_ROLE_REFUSAL_CODE;
use tearleads_client::repos::intent_ops::{RecordIntentErrorCas, record_local_intent_error_cas};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    WOKEN_REFUSED_MOVE_HOLD_KIND,
};

use super::super::SyncError;
use super::super::document_write::DocumentCreateAck;

/// Maximum carried descendant rekeys permitted in one inline rotation request
/// (`MAX_ROTATION_CONTAINER_REKEYS` in `@tearleads/validators`), chunk size,
/// and staged ceiling (`MAX_STAGED_CARRIED_REKEYS`).
pub use tearleads_core::keying::limits::{
    MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS, MAX_STAGED_CARRIED_REKEYS_CHUNK,
};
/// Maximum inline container rekeys carried inside a document/blob write.
pub const MAX_INLINE_CONTAINER_REKEYS: usize = 16;
/// Maximum container path length (`MAX_CONTAINER_PATH_LENGTH`), re-exported from `tearleads-client`.
pub use tearleads_client::repos::container_hierarchy::MAX_CONTAINER_PATH_LENGTH;
/// Last manifest epoch at which `POST /containers/{id}/recite` is permitted.
pub const MAX_CONTAINER_RECITATION_EPOCH: u32 = 512;
/// Maximum best-effort descendant re-citations per mutation pass.
pub const MAX_RECITES_PER_PASS: usize = 8;

/// Server `409` code: rotation must carry named descendant rekeys.
pub const CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED: &str = "container_descendant_rekeys_required";
/// Server `409` code: inline document sync rekey must switch to standalone repairs.
pub const CODE_DOCUMENT_SYNC_DESCENDANT_REKEYS_REQUIRED: &str =
    "document_sync_descendant_rekeys_required";
/// Server `409` code: share sits below a stale ancestor chain.
pub const CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED: &str = "container_ancestor_rekeys_required";
/// Server `409` code: create/move would exceed `MAX_CONTAINER_PATH_LENGTH`.
pub const CODE_CONTAINER_PATH_TOO_DEEP: &str = "container_path_too_deep";
/// Server `409` code: structural change would exceed `MAX_STAGED_CARRIED_REKEYS`.
pub const CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED: &str =
    "container_carried_rekey_limit_reached";
/// Server `409` code: carried-rekey stage expired before chunk upload or promotion.
pub const CODE_CARRIED_REKEY_STAGE_EXPIRED: &str = "carried_rekey_stage_expired";
/// Server `409` code: carried-rekey stage is missing expected descendant rekeys.
pub const CODE_CARRIED_REKEY_STAGE_INCOMPLETE: &str = "carried_rekey_stage_incomplete";
/// Server `409` code: per-user or per-organization active carried-rekey stage limit reached.
pub const CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED: &str = "carried_rekey_stage_limit_reached";
/// Server `404`/`409` code: carried-rekey stage does not exist or was already consumed.
pub const CODE_CARRIED_REKEY_STAGE_NOT_FOUND: &str = "carried_rekey_stage_not_found";
/// Server `409` code: staged carried descendant rekeys became stale before promotion.
pub const CODE_CARRIED_REKEY_STAGE_STALE: &str = "carried_rekey_stage_stale";
/// Server `409` code: carried-rekey stage target disagrees with committing mutation.
pub const CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH: &str = "carried_rekey_stage_target_mismatch";
/// Server `409` code: cited manifest or KEK head is stale.
pub const CODE_CONTAINER_MUTATION_STATE_STALE: &str = "container_mutation_state_stale";
/// Server `409` code: create manifest already committed (retried create).
pub const CODE_CONTAINER_MANIFEST_ALREADY_EXISTS: &str = "container_manifest_already_exists";

/// Committed KEK acknowledgement inside `ContainerMutationResponse`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerMutationKekAck {
    /// Positive KEK epoch number.
    pub container_key_epoch: u32,
    /// Committed KEK material ID.
    pub container_key_epoch_id: String,
    /// 64-hex `computeContainerKeyEpochHash`.
    pub key_epoch_hash: String,
    /// Optional 64-hex `computeContainerKekKeyringHash` (`None` iff epoch == 1).
    pub keyring_hash: Option<String>,
    /// 64-hex `computeContainerKekRecipientTargetHash`.
    pub key_target_hash: String,
    /// Parent KEK epoch ID (`None` for root).
    pub parent_container_key_epoch_id: Option<String>,
}

/// Validated hash-only acknowledgement from container create/share/rekey/revoke/move.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerMutationAck {
    /// 64-hex bundle citation digest.
    pub bundle_digest: String,
    /// Container ID.
    pub container_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Parent container ID (`None` for root).
    pub parent_id: Option<String>,
    /// Optional system slot (`sys_v1_...`).
    pub system_slot: Option<String>,
    /// Verified manifest epoch (`>= 1`).
    pub manifest_epoch: u64,
    /// 64-hex `manifestHash`.
    pub manifest_hash: String,
    /// 64-hex `eventHash`.
    pub event_hash: String,
    /// Server creation timestamp.
    pub created_at: String,
    /// Server update timestamp.
    pub updated_at: String,
    /// Committed KEK hashes.
    pub container_kek: ContainerMutationKekAck,
}

/// Validated acknowledgement for a rotation (`rekey`, `revoke`, `move`) plus
/// any carried descendant rekeys in request order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerRotationAck {
    /// Primary mutation acknowledgement.
    pub primary: ContainerMutationAck,
    /// Carried descendant rekey acknowledgements in exact request order.
    pub carried_rekeys: Vec<ContainerMutationAck>,
}

/// Validated acknowledgement for `POST /containers/with-metadata-document`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerCreateWithMetadataAck {
    /// Container create acknowledgement.
    pub container: ContainerMutationAck,
    /// Metadata document create acknowledgement.
    pub metadata_document: DocumentCreateAck,
}

/// Validated acknowledgement for `POST /containers/{id}/recite`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerReciteAck {
    /// 64-hex bundle citation digest.
    pub bundle_digest: String,
    /// Container ID.
    pub container_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Parent container ID (`None` for root).
    pub parent_id: Option<String>,
    /// Optional system slot.
    pub system_slot: Option<String>,
    /// Verified manifest epoch (`>= 2`).
    pub manifest_epoch: u64,
    /// 64-hex `manifestHash`.
    pub manifest_hash: String,
    /// 64-hex `eventHash`.
    pub event_hash: String,
    /// Server creation timestamp.
    pub created_at: String,
    /// Server update timestamp.
    pub updated_at: String,
}

impl ContainerReciteAck {
    /// Whether this names the folder of `plan`, in the same place.
    pub(super) fn names_folder_of(&self, plan: &ContainerMutationPlanHead) -> bool {
        self.container_id == plan.container_id
            && self.organization_id == plan.organization_id
            && self.parent_id == plan.parent_id
            && self.system_slot == plan.system_slot
    }

    /// Whether this names the event and the manifest that `plan` signed.
    pub(super) fn names_manifest_of(&self, plan: &ContainerMutationPlanHead) -> bool {
        self.manifest_epoch == plan.epoch
            && self.manifest_hash == plan.manifest_hash
            && self.event_hash == plan.event_hash
    }
}

/// Locally authored container mutation head correlated against a server
/// acknowledgement before advancing durable SQLite checkpoints and caches.
#[derive(Debug, Clone)]
pub struct ContainerMutationPlanHead {
    /// Container ID.
    pub container_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Parent container ID (`None` for root).
    pub parent_id: Option<String>,
    /// Metadata document ID.
    pub metadata_document_id: String,
    /// Optional system slot.
    pub system_slot: Option<String>,
    /// Signed manifest epoch (`>= 1`).
    pub epoch: u64,
    /// Canonical 64-hex `eventHash`.
    pub event_hash: String,
    /// Canonical 64-hex `manifestHash`.
    pub manifest_hash: String,
    /// Signed event body JSON.
    pub body: Value,
    /// Signed access event JSON.
    pub event: Value,
    /// Derived access manifest JSON.
    pub manifest: Value,
    /// Normalized manifest state JSON.
    pub state: Value,
    /// Container key epoch JSON (`None` for `container.recite`).
    pub key_epoch: Option<Value>,
    /// Newly sealed keyring JSON for rotations (`None` for create/share/recite).
    pub keyring: Option<Value>,
    /// Unchanged keyring JSON for shares (`None` when epoch 1 or rotation).
    pub previous_keyring: Option<Value>,
    /// Complete wraps JSON array for the epoch.
    pub wraps: Vec<Value>,
    /// Effective access level for the local `containers` row (`"admin"` or `"write"`).
    pub effective_access_level: String,
}

/// Parses a `409 container_descendant_rekeys_required` error, returning
/// `Ok(Some(required_container_ids))` when present, `Ok(None)` for unrelated
/// errors, or `Err(SyncError::ContainerCarriedRekeyLimit)` / `SyncError::Protocol`
/// when `requiredContainerIds` exceeds `MAX_STAGED_CARRIED_REKEYS`, is
/// missing/empty, or contains invalid entries.
///
/// # Errors
/// Returns [`SyncError::ContainerCarriedRekeyLimit`] if `requiredContainerIds`
/// exceeds `MAX_STAGED_CARRIED_REKEYS`, or [`SyncError::Protocol`] if missing,
/// empty, or malformed.
pub fn parse_descendant_rekeys_required(err: &SyncError) -> Result<Option<Vec<String>>, SyncError> {
    let SyncError::HttpStatus(http) = err else {
        return Ok(None);
    };
    if http.status != 409 || http.code.as_deref() != Some(CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED)
    {
        return Ok(None);
    }
    let body = &http.body;
    let arr = body
        .as_ref()
        .and_then(|b| b.get("requiredContainerIds"))
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol(
                "409 container_descendant_rekeys_required missing non-empty requiredContainerIds"
                    .to_owned(),
            )
        })?;
    if arr.len() > MAX_STAGED_CARRIED_REKEYS {
        return Err(SyncError::ContainerCarriedRekeyLimit);
    }
    let mut ids = Vec::with_capacity(arr.len());
    for entry in arr {
        let id = entry.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::protocol("requiredContainerIds contains empty or non-string entry")
        })?;
        ids.push(id.to_owned());
    }
    Ok(Some(ids))
}

/// Maps terminal structural `409` HTTP errors (`container_path_too_deep`,
/// `container_carried_rekey_limit_reached`) into typed [`SyncError`] variants.
#[must_use]
pub fn classify_container_mutation_http_error(err: SyncError) -> SyncError {
    if err.is_conflict_with_code(CODE_CONTAINER_PATH_TOO_DEEP) {
        SyncError::ContainerPathTooDeep
    } else if err.is_conflict_with_code(CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED) {
        SyncError::ContainerCarriedRekeyLimit
    } else {
        err
    }
}

/// Whether the server refused a change because something it builds on has changed
/// since this device read it. Reading it again can settle that.
pub(super) fn is_outdated_state_error(err: &SyncError) -> bool {
    err.is_conflict_with_code(CODE_CONTAINER_MUTATION_STATE_STALE)
}

pub(crate) fn classify_parkable_intent_http_error<'a>(
    err: &SyncError,
    denied_code: &'a str,
) -> Option<(LocalIntentSyncStatus, &'a str)> {
    match err {
        SyncError::FolderRoleRefuted => Some((
            LocalIntentSyncStatus::Blocked,
            REFUTED_FOLDER_ROLE_REFUSAL_CODE,
        )),
        SyncError::TwoFactorRequired(_) => {
            Some((LocalIntentSyncStatus::Denied, "two_factor_required"))
        }
        SyncError::HttpStatus(http)
            if http.status == 403
                && http.code.as_deref() == Some("organization_two_factor_required") =>
        {
            Some((LocalIntentSyncStatus::Denied, "two_factor_required"))
        }
        SyncError::HttpStatus(http) if http.status == 403 => {
            Some((LocalIntentSyncStatus::Denied, denied_code))
        }
        SyncError::HttpStatus(http)
            if http.status == 404
                && matches!(
                    http.code.as_deref(),
                    Some("container_not_found" | "container_unavailable")
                ) =>
        {
            Some((LocalIntentSyncStatus::Unavailable, "destination_deleted"))
        }
        SyncError::HttpStatus(http) if http.status == 404 => Some((
            LocalIntentSyncStatus::Unavailable,
            "remote_not_found_uncoded",
        )),
        SyncError::ContainerPathTooDeep => Some((LocalIntentSyncStatus::Blocked, "path_too_deep")),
        SyncError::ContainerCarriedRekeyLimit => Some((
            LocalIntentSyncStatus::Blocked,
            "carried_rekey_limit_reached",
        )),
        SyncError::ContainerMoveCycle => Some((LocalIntentSyncStatus::Blocked, "container_cycle")),
        SyncError::HttpStatus(http) if matches!(http.status, 400 | 409 | 422) => {
            let refusal = if http.status == 409 {
                match http.code.as_deref() {
                    Some(CODE_CONTAINER_PATH_TOO_DEEP) => "path_too_deep",
                    Some(CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED) => {
                        "carried_rekey_limit_reached"
                    }
                    _ => "server_rejected",
                }
            } else {
                "server_rejected"
            };
            Some((LocalIntentSyncStatus::Blocked, refusal))
        }
        _ => None,
    }
}

/// Like [`classify_parkable_intent_http_error`], but a move of a folder or note whose
/// folders are outdated is tried again: the next try reads them anew.
pub(crate) fn classify_parkable_move_error<'a>(
    err: &SyncError,
    denied_code: &'a str,
) -> Option<(LocalIntentSyncStatus, &'a str)> {
    if err.is_conflict_with_code(CODE_CONTAINER_MUTATION_STATE_STALE) {
        return None;
    }
    classify_parkable_intent_http_error(err, denied_code)
}

/// Classifies terminal 4xx HTTP / 2FA intent-replay errors into `local_intents`
/// error state via CAS and returns `Ok(true)` when parked; transient failures
/// propagate as `Err(err)`.
///
/// # Errors
/// Returns [`SyncError`] on transient transport/5xx errors or SQLite failure.
pub fn park_or_propagate_intent_http_error<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    intent: &LocalIntentRecord,
    err: SyncError,
    denied_code: &str,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let classify = match lane {
        LocalIntentLane::ContainerMove => classify_parkable_move_error,
        _ => classify_parkable_intent_http_error,
    };
    let Some((status, code)) = classify(&err, denied_code) else {
        return Err(err);
    };
    let msg = err.to_string();
    let clear_woken_hold = matches!(
        &intent.hold,
        LocalIntentHold::Held { kind, .. } if kind == WOKEN_REFUSED_MOVE_HOLD_KIND
    );
    let parked = record_local_intent_error_cas(
        storage,
        &RecordIntentErrorCas {
            lane,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status: status,
            failure_code: Some(code),
            last_error: &msg,
            hold: clear_woken_hold.then_some(&LocalIntentHold::None),
            now_iso,
        },
    )?;
    Ok(parked)
}

/// Returns `true` when `err` explicitly reports that a document targeted by a
/// user-initiated purge or unlink is already absent/purged on the server.
/// Bare `404` responses without a server error `code` are NOT matched so an
/// ambiguous gateway/route 404 never triggers local data deletion.
#[must_use]
pub fn is_already_purged_or_missing_doc_error(err: &SyncError) -> bool {
    match err {
        SyncError::HttpStatus(http) if http.status == 404 => matches!(
            http.code.as_deref(),
            Some("document_not_found" | "document_purged" | "document_already_purged")
        ),
        SyncError::HttpStatus(http) if matches!(http.status, 409 | 410) => matches!(
            http.code.as_deref(),
            Some("document_purged" | "document_already_purged")
        ),
        _ => false,
    }
}

/// Returns `true` when `err` explicitly reports that a container targeted by
/// unlink or delete is already absent on the server. Bare `404` or generic
/// `"not_found"` responses are NOT matched so an ambiguous or ancestor 404
/// never tears down local state.
#[must_use]
pub fn is_already_deleted_container_error(err: &SyncError) -> bool {
    err.is_not_found_with_code("container_not_found")
}

/// Whether the user lacks the access, as to something moved to another's folder.
/// An organization that wants a second factor refuses everything alike, which is
/// for the user to hear and not about one item.
pub(crate) fn is_forbidden_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if http.status == 403
                && http.code.as_deref() != Some("organization_two_factor_required")
    )
}

/// Whether a document cannot be taken out of a folder: the folder is gone, or one
/// that the document stays in needs a new key first, and this user cannot see to
/// that. Some folder on its path is then closed to them or gone, or more folders
/// than one change may renew depend on it.
pub(super) fn is_impossible_unlink_error(err: &SyncError) -> bool {
    is_already_deleted_container_error(err)
        || matches!(
            err,
            SyncError::ContainerKekRepairInaccessible { .. }
                | SyncError::ContainerCarriedRekeyLimit
        )
}

/// Whether `err` is about this document or folder alone: it has changed since it
/// was read, or is out of reach. It is kept, and the rest of the deletion goes on.
/// An answer that contradicts a signature is for the user to hear instead.
pub(super) fn keeps_one_item(err: &SyncError) -> bool {
    is_forbidden_error(err)
        || err.is_http_status(409)
        || matches!(err, SyncError::ContainerAuthorAccess(_))
}

/// Returns `true` when `(status, code)` represents a transient carried-rekey
/// stage conflict (`limit_reached`, `expired`, `not_found`, `stale`, or
/// `incomplete`, including `404 carried_rekey_stage_not_found` after expiry
/// cleanup during chunk upload).
#[must_use]
pub fn is_retryable_stage_status(status: u16, code: Option<&str>) -> bool {
    (status == 409
        && matches!(
            code,
            Some(
                CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED
                    | CODE_CARRIED_REKEY_STAGE_EXPIRED
                    | CODE_CARRIED_REKEY_STAGE_NOT_FOUND
                    | CODE_CARRIED_REKEY_STAGE_STALE
                    | CODE_CARRIED_REKEY_STAGE_INCOMPLETE
            )
        ))
        || (status == 404 && code == Some(CODE_CARRIED_REKEY_STAGE_NOT_FOUND))
}

/// Returns `true` when `err` indicates a carried-rekey stage was invalidated
/// or swept (`expired`, `not_found`, `stale`, or `incomplete`, including
/// `404 carried_rekey_stage_not_found`), so immediately re-reading and
/// re-planning can recover. Excludes `limit_reached` (quota exhaustion needs
/// caller backoff rather than immediate re-plan).
#[must_use]
pub(crate) fn is_stage_overtaken_conflict(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if is_retryable_stage_status(http.status, http.code.as_deref())
                && http.code.as_deref() != Some(CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED)
    )
}

/// Returns `true` when `err` is a transient carried-rekey stage conflict
/// (`limit_reached`, `expired`, `not_found`, `stale`, or `incomplete`) that
/// may succeed later (including `404 carried_rekey_stage_not_found` after
/// expiry cleanup during chunk upload).
#[must_use]
pub fn is_retryable_stage_conflict(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if is_retryable_stage_status(http.status, http.code.as_deref())
    )
}
