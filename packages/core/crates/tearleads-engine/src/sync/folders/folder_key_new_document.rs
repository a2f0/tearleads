//! The folder that a new document is encrypted for.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::PureRustBulkCrypto;

use super::FolderPublicKey;
use crate::sync::SyncError;
use crate::sync::crawl::container_path_access::resolve_verified_container_write_access_level;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::transport::http::SyncHttpClient;

pub(in crate::sync) struct VerifiedTargetContainer {
    pub(in crate::sync) org_id: String,
    pub(in crate::sync) ctr_mh: String,
    pub(in crate::sync) ctr_ke_id: String,
    pub(in crate::sync) ctr_ke: u32,
    pub(in crate::sync) public_key: FolderPublicKey,
    pub(in crate::sync) dep_hashes: Vec<String>,
    pub(in crate::sync) target_path_refs: Vec<Value>,
}

/// A folder that this user may write to, ready for a new document.
pub(in crate::sync) struct FolderForNewDocument {
    pub(in crate::sync) projection: Value,
    pub(in crate::sync) effective_access: &'static str,
    pub(in crate::sync) target: VerifiedTargetContainer,
}

impl FolderForNewDocument {
    /// The folder of the verified `projection`, which this user may write to with
    /// `effective_access`.
    pub(in crate::sync) fn of(
        projection: Value,
        effective_access: &'static str,
    ) -> Result<Self, SyncError> {
        let target = extract_target_container(&projection)?;
        Ok(Self {
            projection,
            effective_access,
            target,
        })
    }
}

/// Checks write access to the folder of the verified `projection`, then renews
/// the outdated keys on its path, if there are any, and checks the folder that
/// the server answered with again.
pub(in crate::sync) fn target_for_new_document<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    projection: Value,
    now_iso: &str,
) -> Result<FolderForNewDocument, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let access_to = |folder: &Value, exec: &DefaultSyncLaneExecutor| {
        resolve_verified_container_write_access_level(
            folder,
            &exec.author().signer_user_id,
            exec.group_policies(),
        )
    };
    access_to(&projection, exec)?;
    let projection = MutationPorts {
        exec,
        storage,
        client,
        crypto: &PureRustBulkCrypto,
        rng,
        held,
    }
    .folder_for_wrapping(projection, now_iso)?;
    let effective_access = access_to(&projection, exec)?;
    FolderForNewDocument::of(projection, effective_access)
}

pub(in crate::sync) fn extract_target_container(
    ctr_proj: &Value,
) -> Result<VerifiedTargetContainer, SyncError> {
    let path = ctr_proj
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("container projection missing path"))?;
    let leaf_m = path
        .last()
        .ok_or_else(|| SyncError::protocol("container projection empty path"))?;
    let keks = ctr_proj
        .get("containerKeks")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let leaf_k = keks
        .last()
        .ok_or_else(|| SyncError::protocol("container projection missing leaf KEK"))?;
    let leaf_state = leaf_m
        .get("state")
        .ok_or_else(|| SyncError::protocol("container leaf missing state"))?;
    let ctr_ke = u32::try_from(
        leaf_k
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::protocol("container leaf KEK missing epoch"))?,
    )
    .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
    let mut dep_hashes = Vec::with_capacity(path.len());
    let mut target_path_refs = Vec::with_capacity(path.len());
    for node in path {
        let mh = req_field(node, "manifestHash", "container path bundle")?;
        let cid = req_field(
            node.get("state")
                .ok_or_else(|| SyncError::protocol("path missing state"))?,
            "containerId",
            "container path state",
        )?;
        dep_hashes.push(mh.to_owned());
        target_path_refs.push(crate::json_obj! { "containerId": cid, "manifestHash": mh });
    }
    Ok(VerifiedTargetContainer {
        org_id: req_field(leaf_state, "organizationId", "container leaf state")?.to_owned(),
        ctr_mh: req_field(leaf_m, "manifestHash", "container leaf manifest")?.to_owned(),
        ctr_ke_id: req_field(leaf_k, "containerKeyEpochId", "container leaf KEK")?.to_owned(),
        ctr_ke,
        public_key: FolderPublicKey::of_path(path, keks)?,
        dep_hashes,
        target_path_refs,
    })
}
