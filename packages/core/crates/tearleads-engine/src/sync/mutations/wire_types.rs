//! Container mutation wire constants, acknowledgement types, and `409`
//! conflict parsers (`container_descendant_rekeys_required`,
//! `document_sync_descendant_rekeys_required`).

use serde_json::Value;

use super::super::SyncError;
use super::super::document_write::DocumentCreateAck;

/// Maximum carried descendant rekeys permitted in one rotation request
/// (`MAX_ROTATION_CONTAINER_REKEYS` in `@tearleads/validators`).
pub const MAX_ROTATION_CONTAINER_REKEYS: usize = 256;
/// Maximum inline container rekeys carried inside a document/blob write.
pub const MAX_INLINE_CONTAINER_REKEYS: usize = 16;
/// Maximum container path length (`MAX_CONTAINER_PATH_LENGTH`).
pub const MAX_CONTAINER_PATH_LENGTH: usize = 100;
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
/// Server `409` code: structural change would exceed `MAX_ROTATION_CONTAINER_REKEYS`.
pub const CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED: &str =
    "container_carried_rekey_limit_reached";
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
/// when `requiredContainerIds` exceeds `MAX_ROTATION_CONTAINER_REKEYS`, is
/// missing/empty, or contains invalid entries.
///
/// # Errors
/// Returns [`SyncError::ContainerCarriedRekeyLimit`] if `requiredContainerIds`
/// exceeds `MAX_ROTATION_CONTAINER_REKEYS`, or [`SyncError::Protocol`] if missing,
/// empty, or malformed.
pub fn parse_descendant_rekeys_required(err: &SyncError) -> Result<Option<Vec<String>>, SyncError> {
    let SyncError::HttpStatus {
        status: 409,
        code: Some(code),
        body,
        ..
    } = err
    else {
        return Ok(None);
    };
    if code != CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED {
        return Ok(None);
    }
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
    if arr.len() > MAX_ROTATION_CONTAINER_REKEYS {
        return Err(SyncError::ContainerCarriedRekeyLimit);
    }
    let mut ids = Vec::with_capacity(arr.len());
    for entry in arr {
        let id = entry.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol(
                "requiredContainerIds contains empty or non-string entry".to_owned(),
            )
        })?;
        ids.push(id.to_owned());
    }
    Ok(Some(ids))
}

/// Maps terminal structural `409` HTTP errors (`container_path_too_deep`,
/// `container_carried_rekey_limit_reached`) into typed [`SyncError`] variants.
#[must_use]
pub fn classify_container_mutation_http_error(err: SyncError) -> SyncError {
    match &err {
        SyncError::HttpStatus {
            status: 409,
            code: Some(code),
            ..
        } if code == CODE_CONTAINER_PATH_TOO_DEEP => SyncError::ContainerPathTooDeep,
        SyncError::HttpStatus {
            status: 409,
            code: Some(code),
            ..
        } if code == CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED => {
            SyncError::ContainerCarriedRekeyLimit
        }
        _ => err,
    }
}
