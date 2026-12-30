//! End-to-end tests verifying that folder metadata mutations (`RenameContainer`)
//! use the enrolled device's HKDF peer ID, embed a signed `PeerClaim`, and match
//! `peer_id_for_document` so pull preemption detection works identically across
//! document and container-metadata lanes.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, list_document_verified_attribution,
};
use tearleads_client::repos::documents::get_document;
use tearleads_core::keying::document::peer_claim::derive_peer_claim_peer_id;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

use crate::app_mutation_tests::BOB_LAPTOP;
use crate::app_scenario_fixture::LAPTOP;
use crate::attribution_lost_ack_parity_tests::{SharedNoteWorld, setup_shared_note_world};
use crate::attribution_parity_tests::device_signer_id;
use crate::error::SimError;

#[test]
fn folder_rename_uses_hkdf_peer_claim_matching_executor_preemption_peer() -> Result<(), SimError> {
    let SharedNoteWorld {
        mut world, doc_id, ..
    } = setup_shared_note_world(0xA771_2B05, "FolderClaim", "Genesis")?;
    let alice_uid = world.device(LAPTOP)?.user_id().to_owned();
    let laptop_signer_id = device_signer_id(world.device(LAPTOP)?)?;
    let laptop_pk = tearleads_engine::auth::enrolled_signer::EnrolledSigner::from_enrollment(
        &world.device(LAPTOP)?.enrollment()?,
    )
    .map_err(|e| SimError::Internal(format!("from_enrollment: {e}")))?
    .signing_public_key;

    let folder_id = {
        let db = world.device(LAPTOP)?.database()?;
        tearleads_client::repos::documents::list_document_container_links(db, &doc_id)?
            .into_iter()
            .next()
            .expect("folder_id")
    };
    let meta_doc_id = get_container(world.device(LAPTOP)?.database()?, &folder_id)?
        .and_then(|c| c.metadata_document_id)
        .expect("synced folder must have metadata_document_id");

    // Rename the synced folder via production EngineContainerService/RenameContainer
    // and pump the sync loop so the metadata document pushes to the server and
    // pulls onto Bob's device.
    world
        .device(LAPTOP)?
        .rename_folder(&folder_id, "Renamed Engineering")?;
    world.settle()?;

    // Verify the container-metadata row's peer_salt derives the exact HKDF peer
    // used by `executor.peer_id_for_document` AND that the rename span settled
    // as `Authored` under that exact HKDF peer with LAPTOP's PeerClaim on BOTH
    // LAPTOP (push-ack path) and BOB_LAPTOP (cold pull path)!
    let meta_row = get_document(
        world.device(LAPTOP)?.database()?,
        CONTAINER_METADATA_APP_KIND,
        &folder_id,
    )?
    .expect("container-metadata document row");
    let salt = meta_row
        .peer_salt
        .as_deref()
        .expect("container-metadata row must have peer_salt");
    let expected_hkdf_peer = derive_peer_claim_peer_id(&laptop_pk, &meta_doc_id, salt)
        .map_err(|e| SimError::Internal(format!("derive_peer_claim_peer_id: {e}")))?
        .to_string();

    for device_name in [LAPTOP, BOB_LAPTOP] {
        let ledger = list_document_verified_attribution(
            world.device(device_name)?.database()?,
            CONTAINER_METADATA_APP_KIND,
            &folder_id,
        )?;
        let authored_span = ledger
            .iter()
            .find(|s| s.peer_id == expected_hkdf_peer)
            .unwrap_or_else(|| {
                panic!(
                    "RenameContainer must write under enrolled HKDF peer {expected_hkdf_peer} on {device_name}; got {ledger:?}"
                )
            });
        assert_eq!(
            authored_span.authority_kind,
            AttributionAuthorityKind::Authored
        );
        assert_eq!(authored_span.writer_user_id, alice_uid);
        assert_eq!(authored_span.author_user_id, alice_uid);
        assert_eq!(authored_span.author_device_id, laptop_signer_id);
    }
    Ok(())
}
