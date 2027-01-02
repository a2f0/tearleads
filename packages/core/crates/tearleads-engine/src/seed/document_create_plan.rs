//! Signed online `POST /documents` create plans for seeded documents.

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, RngPort};

use crate::sync::UpdateSeal;
use crate::sync::document_sync_wire::MAX_DOCUMENT_SYNC_REQUEST_BYTES;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::folder_key_currency::new_document::extract_target_container;
use crate::sync::mutations::{
    ContainerMutationAuthor, DocumentCreatePlan, build_new_document_plan,
};

use super::SeedError;
use super::document_builder::BuiltSeedDocument;

/// Builds the create plan of a seeded document, like [`build_document_create_plan`].
///
/// # Errors
/// As [`build_document_create_plan`], and [`SeedError::InvalidSpec`] on an update
/// that is too large to send.
pub fn build_seeded_document_create_plan<C, R>(
    crypto: &C,
    rng: &mut R,
    container_projection: &Value,
    document_id: &str,
    built: &BuiltSeedDocument,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<DocumentCreatePlan, SeedError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let plan = build_document_create_plan(
        crypto,
        rng,
        container_projection,
        document_id,
        &built.updates,
        author,
        signed_at,
    )?;
    let serialized_len = plan.request.get("initialSync").map_or(0, |initial_sync| {
        serde_json::to_string(initial_sync).map_or(usize::MAX, |s| s.len())
    });
    if serialized_len <= MAX_DOCUMENT_SYNC_REQUEST_BYTES {
        Ok(plan)
    } else {
        Err(SeedError::InvalidSpec(format!(
            "seeded document {document_id} initialSync payload ({serialized_len} bytes) exceeds MAX_DOCUMENT_SYNC_REQUEST_BYTES ({MAX_DOCUMENT_SYNC_REQUEST_BYTES})"
        )))
    }
}

/// Builds a complete signed `POST /documents` create plan (DEK minting, ML-KEM
/// container wrap, `document.link` access event, link-set manifest, signed
/// `contentKeyBundle`, and, unless `updates` is empty, the encrypted `initialSync`
/// update with signed `WriteHeader`) from a container `writer_projection`.
///
/// # Errors
/// Returns [`SeedError::Sync`] if the container projection or the update is malformed,
/// the folder's key has to be renewed first
/// ([`ContainerKekRepairRequired`](crate::sync::SyncError::ContainerKekRepairRequired)), or
/// cryptography fails.
pub fn build_document_create_plan<C, R>(
    crypto: &C,
    rng: &mut R,
    container_projection: &Value,
    document_id: &str,
    updates: &[u8],
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<DocumentCreatePlan, SeedError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let folder = extract_target_container(container_projection)?;
    let mut plan = build_new_document_plan(rng, author, &folder, Some(document_id), signed_at)?;
    if !updates.is_empty() {
        let update_id = random_uuid_v4(rng)?;
        let sealed = UpdateSeal {
            organization_id: &folder.org_id,
            document_id,
            content_key_epoch: 1,
            dek: &plan.document_dek,
            link_set_manifest_hash: &plan.manifest_hash,
            target_hash: &plan.target_hash,
            dependency_manifest_hashes: &folder.dep_hashes,
            writer: author.into(),
            signed_at,
        }
        .seal_bytes(crypto, rng, &update_id, updates)?;
        plan.set_initial_sync(
            &update_id,
            json!({ "outgoingUpdates": [sealed.wire.to_json()] }),
        );
    }
    Ok(plan)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::blobs::PureRustBulkCrypto;
    use crate::sync::SyncError;
    use crate::sync::mutations::rebase_container_writer_projection;
    use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
    use crate::test_support::TestRng;

    #[test]
    fn a_document_is_seeded_for_a_current_folder_key_only() {
        let world = World::up_to_date();
        let folder = folder_in(&mut TestRng(91), &world.shared, "ctr-sub", &world.alice);
        let plan = |folder: &Value| {
            let (crypto, rng) = (&PureRustBulkCrypto, &mut TestRng(92));
            let author = &world.alice.author;
            build_document_create_plan(crypto, rng, folder, "doc-1", &[], author, NOW)
        };
        assert!(plan(&folder).is_ok());

        let outdated = rebase_container_writer_projection(&folder, &world.current).unwrap();
        assert!(matches!(
            plan(&outdated),
            Err(SeedError::Sync(SyncError::ContainerKekRepairRequired { container_id }))
                if container_id == "ctr-sub"
        ));

        // Without its key levels, nothing says whether the key is current.
        let mut unknown = outdated;
        let levels = unknown["containerKeks"].as_array_mut().unwrap();
        let _ = levels.remove(0);
        assert!(plan(&unknown).is_err());
    }
}
