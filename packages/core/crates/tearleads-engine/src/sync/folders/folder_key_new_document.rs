//! The folder that a new document is encrypted for.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::PureRustBulkCrypto;

use super::FolderPublicKey;
use crate::sync::SyncError;
use crate::sync::crawl::container_path_access::resolve_verified_container_write_access_level;
pub(crate) use crate::sync::folders::folder_key_parse::extract_target_container;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::transport::http::SyncHttpClient;

/// What a new document has to say of its folder.
pub(crate) struct VerifiedTargetContainer {
    pub(crate) container_id: String,
    pub(crate) org_id: String,
    pub(crate) ctr_mh: String,
    pub(crate) ctr_ke_id: String,
    pub(crate) ctr_ke: u32,
    pub(crate) public_key: FolderPublicKey,
    /// The manifest hashes of the folders on its path, sorted, each once.
    pub(crate) dep_hashes: Vec<String>,
    pub(crate) target_path_refs: Vec<Value>,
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
            VerifiedContainerProjectionRef::from_verified(folder),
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
