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

use crate::app_device::APP_KIND;
use crate::app_mutation_tests::BOB_LAPTOP;
use crate::app_scenario_fixture::{LAPTOP, PHONE};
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

fn build_bogus_peer_claim_flood_bytes(doc_id: &str, spoofed_peer: u64, count: u32) -> Vec<u8> {
    use loro::LoroDoc;
    use tearleads_core::keying::document::peer_claim::{
        DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, SignedDocumentPeerClaim,
        encode_signed_document_peer_claim, peer_claim_metadata_key,
    };
    use tearleads_engine::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
    use tearleads_engine::crdt::{encode_version_vector, export_updates_since};

    let fake_doc = LoroDoc::new();
    fake_doc.set_peer_id(spoofed_peer).unwrap();
    let before = encode_version_vector(&fake_doc);
    let meta = fake_doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let claim_key = peer_claim_metadata_key(spoofed_peer);
    for i in 0..count {
        let bogus_claim = SignedDocumentPeerClaim {
            payload: DocumentPeerClaimPayload {
                author_device_id: "device:00000000-0000-4000-8000-000000000001:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
                author_key_fingerprint: "b".repeat(64),
                author_user_id: format!("00000000-0000-4000-8000-{i:012}"),
                document_id: doc_id.to_owned(),
                peer_id: spoofed_peer.to_string(),
                peer_salt: format!("salt-{i}"),
                signed_at: "2026-04-12T12:00:00.000Z".to_owned(),
                version: DOCUMENT_PEER_CLAIM_VERSION,
            },
            signature: "AAAA".to_owned(),
        };
        meta.insert(
            &claim_key,
            encode_signed_document_peer_claim(&bogus_claim)
                .unwrap()
                .as_str(),
        )
        .unwrap();
        fake_doc.commit();
    }
    export_updates_since(&fake_doc, Some(&before)).unwrap()
}

/// Regression test for warmup budget starvation: 65 forged `PeerClaim`
/// `authorUserId` ops on page 1 must NOT exhaust the 64-user `WriteHeader`
/// warmup budget and break a later page uploaded by a fresh collaborator Dave.
#[test]
fn bogus_claim_authors_do_not_starve_write_header_warmup_on_later_pages() -> Result<(), SimError> {
    const DAVE_LAPTOP: &str = "dave-laptop";
    let SharedNoteWorld {
        mut world, doc_id, ..
    } = setup_shared_note_world(0xA771_2B06, "StarveFolder", "Genesis")?;
    let folder_id = {
        let db = world.device(LAPTOP)?.database()?;
        tearleads_client::repos::documents::list_document_container_links(db, &doc_id)?
            .into_iter()
            .next()
            .expect("folder_id")
    };

    // Take PHONE offline BEFORE adding Dave so PHONE has never warmed Dave's identity!
    world
        .device(crate::app_scenario_fixture::PHONE)?
        .go_offline()?;
    let dave_uid = world.add_member_user(&[DAVE_LAPTOP])?;
    world.device(DAVE_LAPTOP)?.start_sync()?;
    world.settle()?;
    world
        .device(LAPTOP)?
        .share_folder(&folder_id, &dave_uid, "write")?;
    world.settle()?;

    // Page 1 update: Bob appends 65 distinct bogus `authorUserId` PeerClaim ops under one peer.
    let bogus_bytes = build_bogus_peer_claim_flood_bytes(&doc_id, 888_000_001, 65);
    crate::attribution_peer_claim_tests::queue_relayed_delta_on_device(
        world.device(BOB_LAPTOP)?,
        &doc_id,
        &bogus_bytes,
        |_| {},
    )?;
    world
        .device(BOB_LAPTOP)?
        .request_document_sync(&doc_id, &doc_id)?;
    world.device(BOB_LAPTOP)?.step()?;
    world.settle()?;

    // Page 2 update: Dave (unknown to PHONE) writes an honest edit with a valid WriteHeader + PeerClaim.
    world
        .device(DAVE_LAPTOP)?
        .write_text(&doc_id, "Genesis\nFrom Dave")?;
    world.settle()?;

    // Force 1 update per pull page so Bob's bogus page 1 runs BEFORE Dave's page 2!
    world.server()?.faults.force_pull_page_limit = Some(1);
    world
        .device(crate::app_scenario_fixture::PHONE)?
        .go_online()?;
    world
        .device(crate::app_scenario_fixture::PHONE)?
        .request_document_sync(&doc_id, &doc_id)?;
    world.settle()?;

    // PHONE must NOT fail with "missing verified writer public key" — it must pull all pages
    // and credit Dave's edit as Authored!
    let phone_text = crate::app_mutation_tests::note_text(
        &mut world,
        crate::app_scenario_fixture::PHONE,
        &doc_id,
    );
    assert!(
        phone_text.contains("From Dave"),
        "PHONE must complete multi-page pull past 65 bogus claim authors; got {phone_text:?}"
    );
    let ledger = list_document_verified_attribution(
        world
            .device(crate::app_scenario_fixture::PHONE)?
            .database()?,
        crate::app_device::APP_KIND,
        &doc_id,
    )?;
    let dave_span = ledger
        .iter()
        .find(|s| s.writer_user_id == dave_uid)
        .expect("Dave's update must be attributed on PHONE");
    assert_eq!(dave_span.authority_kind, AttributionAuthorityKind::Authored);
    assert_eq!(dave_span.author_user_id, dave_uid);
    Ok(())
}

fn build_signed_peer_claim_update_bytes(
    rng: &mut dyn tearleads_client::ports::RngPort,
    doc_id: &str,
    salt: &str,
    signer: &tearleads_engine::sync::peer_claim::PeerClaimSigner,
    text: &str,
    signed_at: &str,
) -> Result<(u64, Vec<u8>), SimError> {
    use loro::LoroDoc;
    use tearleads_engine::crdt::{encode_version_vector, export_updates_since};
    use tearleads_engine::sync::peer_claim::ensure_peer_claim_in_doc;

    let peer = derive_peer_claim_peer_id(&signer.public_key, doc_id, salt)
        .map_err(|e| SimError::Internal(e.to_string()))?;
    let doc = LoroDoc::new();
    doc.set_peer_id(peer).unwrap();
    let before = encode_version_vector(&doc);
    let _ = ensure_peer_claim_in_doc(&doc, rng, peer, doc_id, salt, signer, signed_at)
        .map_err(|e| SimError::Internal(e.to_string()))?;
    doc.get_text("text").insert(0, text).unwrap();
    doc.commit();
    let bytes = export_updates_since(&doc, Some(&before)).unwrap();
    Ok((peer, bytes))
}

fn enrolled_peer_claim_signer(
    dev: &mut crate::app_device::AppDevice,
    uid: &str,
) -> Result<tearleads_engine::sync::peer_claim::PeerClaimSigner, SimError> {
    let enrolled = tearleads_engine::auth::enrolled_signer::EnrolledSigner::from_enrollment(
        &dev.enrollment()?,
    )
    .map_err(|e| SimError::Internal(format!("from_enrollment: {e}")))?;
    Ok(
        tearleads_engine::sync::peer_claim::PeerClaimSigner::from_enrolled_signer(uid, &enrolled)
            .expect("enrolled peer claim signer"),
    )
}

/// Regression test: a transient HTTP 503 while warming a `PeerClaim` author
/// must NOT permanently commit the pulled page as `"direct"` and advance the
/// cursor; the pull must retry and settle as `"relayed"` once 503 clears.
/// Also verifies that an unvouched outsider's `PeerClaim` degrades cleanly to
/// `"direct"` instead of aborting the pull with `HashMismatch`.
#[test]
fn transient_503_on_claim_author_warmup_retries_instead_of_committing_direct()
-> Result<(), SimError> {
    const EVE_LAPTOP: &str = "eve-laptop";
    const UNVOUCHED_LAPTOP: &str = "unvouched-laptop";
    let SharedNoteWorld {
        mut world,
        note_local,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_2B07, "Transient503", "Genesis")?;
    let folder_id = {
        let db = world.device(LAPTOP)?.database()?;
        tearleads_client::repos::documents::list_document_container_links(db, &doc_id)?
            .into_iter()
            .next()
            .expect("folder_id")
    };

    world.device(PHONE)?.go_offline()?;
    let eve_uid = world.add_member_user(&[EVE_LAPTOP])?;
    world.device(EVE_LAPTOP)?.start_sync()?;
    let unvouched_uid = world.add_member_user(&[UNVOUCHED_LAPTOP])?;
    world.device(UNVOUCHED_LAPTOP)?.start_sync()?;
    world.settle()?;
    world
        .device(LAPTOP)?
        .share_folder(&folder_id, &eve_uid, "write")?;
    world.settle()?;

    let eve_signer = enrolled_peer_claim_signer(world.device(EVE_LAPTOP)?, &eve_uid)?;
    let (eve_peer, eve_bytes) = build_signed_peer_claim_update_bytes(
        &mut world.device(EVE_LAPTOP)?.rng,
        &doc_id,
        "eve-transient-salt",
        &eve_signer,
        "Eve offline note",
        "2026-04-12T12:05:00.000Z",
    )?;
    let unvouched_signer =
        enrolled_peer_claim_signer(world.device(UNVOUCHED_LAPTOP)?, &unvouched_uid)?;
    let (unvouched_peer, unvouched_bytes) = build_signed_peer_claim_update_bytes(
        &mut world.device(UNVOUCHED_LAPTOP)?.rng,
        &doc_id,
        "unvouched-salt",
        &unvouched_signer,
        "Outsider text",
        "2026-04-12T12:05:01.000Z",
    )?;

    crate::attribution_peer_claim_tests::queue_relayed_delta_on_device(
        world.device(LAPTOP)?,
        &note_local,
        &eve_bytes,
        |doc| {
            let _ = doc.import(&unvouched_bytes).unwrap();
        },
    )?;
    world
        .device(LAPTOP)?
        .request_document_sync(&note_local, &doc_id)?;
    world.device(LAPTOP)?.step()?;
    world.settle()?;

    world
        .server()?
        .faults
        .transient_503_user_identity
        .insert(eve_uid.clone(), 1);
    world.device(PHONE)?.go_online()?;
    world
        .device(PHONE)?
        .request_document_sync(&doc_id, &doc_id)?;
    world.settle()?;
    assert_eq!(
        world
            .server()?
            .faults
            .transient_503_user_identity
            .get(&eve_uid)
            .copied(),
        Some(0),
        "transient 503 fault must have fired on Eve's identity fetch"
    );
    // Let the engine's automatic backoff retry timer fire after the transient 503!
    world.wait_until(30_000, |w| {
        let rows =
            list_document_verified_attribution(w.device(PHONE)?.database()?, APP_KIND, &doc_id)?;
        Ok(rows.iter().any(|s| s.peer_id == eve_peer.to_string()))
    })?;
    let ledger =
        list_document_verified_attribution(world.device(PHONE)?.database()?, APP_KIND, &doc_id)?;
    let eve_span = ledger
        .iter()
        .find(|s| s.peer_id == eve_peer.to_string())
        .expect("Eve's relayed peer span must settle on PHONE after retry");
    assert_eq!(eve_span.authority_kind, AttributionAuthorityKind::Relayed);
    assert_eq!(eve_span.author_user_id, eve_uid);
    let outsider_span = ledger
        .iter()
        .find(|s| s.peer_id == unvouched_peer.to_string())
        .expect("unvouched outsider span must commit without HashMismatch");
    assert_eq!(
        outsider_span.authority_kind,
        AttributionAuthorityKind::Direct
    );
    Ok(())
}

/// Negative test: a `PeerClaim` citing a `device:<deviceId>:<postRemovalStateHash>`
/// head where the device is no longer active is refused and falls back to `Direct`.
#[test]
fn post_removal_device_state_hash_peer_claim_is_refused() -> Result<(), SimError> {
    use tearleads_core::canonical::device_signer_name;
    use tearleads_engine::sync::peer_claim::PeerClaimSigner;

    let SharedNoteWorld {
        mut world,
        note_local,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_2B08, "PostRemovalClaim", "Genesis")?;
    let alice_uid = world.device(LAPTOP)?.user_id().to_owned();
    let phone_enrolled = tearleads_engine::auth::enrolled_signer::EnrolledSigner::from_enrollment(
        &world
            .device(crate::app_scenario_fixture::PHONE)?
            .enrollment()?,
    )
    .map_err(|e| SimError::Internal(format!("from_enrollment: {e}")))?;
    let phone_uuid = phone_enrolled.device_id.clone();

    // Remove Alice's PHONE from Alice's device chain and capture the post-removal head hash.
    world
        .device(crate::app_scenario_fixture::PHONE)?
        .go_offline()?;
    world.device(LAPTOP)?.remove_device(&phone_uuid)?;
    world.settle()?;
    let post_removal_hash = world.device(LAPTOP)?.enrollment()?.chain_state_hash;

    // Forge a PeerClaim signed by the removed PHONE key citing the post-removal state hash!
    let mut forged_signer =
        PeerClaimSigner::from_enrolled_signer(&alice_uid, &phone_enrolled).expect("signer");
    forged_signer.device_id =
        device_signer_name(&phone_uuid, &post_removal_hash).expect("device signer name");
    let (forged_peer, forged_bytes) = build_signed_peer_claim_update_bytes(
        &mut world.device(LAPTOP)?.rng,
        &doc_id,
        "post-removal-salt",
        &forged_signer,
        "Post-removal",
        "2026-04-12T12:10:00.000Z",
    )?;

    // LAPTOP relays the post-removal PeerClaim; BOB_LAPTOP pulls and must refuse it (Direct).
    crate::attribution_peer_claim_tests::queue_relayed_delta_on_device(
        world.device(LAPTOP)?,
        &note_local,
        &forged_bytes,
        |_| {},
    )?;
    world
        .device(LAPTOP)?
        .request_document_sync(&note_local, &doc_id)?;
    world.device(LAPTOP)?.step()?;
    world.settle()?;

    let ledger = list_document_verified_attribution(
        world.device(BOB_LAPTOP)?.database()?,
        crate::app_device::APP_KIND,
        &doc_id,
    )?;
    let span = ledger
        .iter()
        .find(|s| s.peer_id == forged_peer.to_string())
        .expect("relayed peer span must exist");
    assert_eq!(
        span.authority_kind,
        AttributionAuthorityKind::Direct,
        "PeerClaim citing post-removal device stateHash must be refused and fall back to Direct"
    );
    assert_eq!(span.writer_user_id, alice_uid);
    assert_eq!(span.author_user_id, "");
    Ok(())
}
