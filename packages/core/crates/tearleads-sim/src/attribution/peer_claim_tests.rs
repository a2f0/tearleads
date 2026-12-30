//! End-to-end multi-device `PeerClaim` security & attribution simulation tests
//! (`#4643` Phase 2b):
//! 1. Offline-merge / server-assisted peer squatting (`"relayed"` vs `"authored"`),
//!    tampered LWW `metadata["peerClaim:*"]` oplog fallback, blame crediting,
//!    and incremental-ledger vs `verifyHistory` 13-tuple parity.
//! 2. Historical revoked-device `PeerClaim` verification across `UserDeviceState`
//!    revocation windows on a cold-pulling collaborator and `verifyHistory`.
//! 3. Cross-document `PeerClaim` replay refusal.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use tearleads_client::ports::StoragePort as _;
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, list_document_verified_attribution,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::keying::document::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, SignedDocumentPeerClaim,
    encode_signed_document_peer_claim, peer_claim_metadata_key,
};
use tearleads_engine::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use tearleads_engine::crdt::{
    decode_base64, encode_base64, encode_version_vector, export_all_updates, export_updates_since,
};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_proto::engine::v1 as pb;

use crate::app_device::APP_KIND;
use crate::app_mutation_tests::{BOB_LAPTOP, note_text};
use crate::app_rpc::rpc;
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::attribution_lost_ack_parity_tests::{SharedNoteWorld, setup_shared_note_world};
use crate::attribution_parity_tests::{
    device_signer_id, ledger_to_parity, run_verify_history, verify_report_to_parity,
};
use crate::error::SimError;

/// Imports raw Loro `imported_bytes` into `relayer`'s local document, optionally
/// runs `mutate_doc` on `relayer`'s own peer, and queues the combined delta as
/// an outgoing update signed & uploaded by `relayer`.
pub(crate) fn queue_relayed_delta_on_device(
    dev: &mut crate::app_device::AppDevice,
    local_id: &str,
    imported_bytes: &[u8],
    mutate_doc: impl FnOnce(&LoroDoc),
) -> Result<(), SimError> {
    let now_iso = "2026-04-12T12:00:00.000Z";
    let update_id = random_uuid_v4(&mut dev.rng)?;
    let rev = random_uuid_v4(&mut dev.rng)?;
    let db = dev.database()?;
    let mut row = get_document(db, APP_KIND, local_id)?
        .ok_or_else(|| SimError::Internal(format!("missing doc row {local_id}")))?;
    let recon = reconstruct_document_from_storage(db, APP_KIND, local_id, 777_001)?;
    let before_vv = encode_version_vector(&recon.doc);
    let _ = recon
        .doc
        .import(imported_bytes)
        .map_err(|e| SimError::Internal(format!("loro import: {e}")))?;
    mutate_doc(&recon.doc);
    recon.doc.commit();
    let delta = export_updates_since(&recon.doc, Some(&before_vv))
        .map_err(|e| SimError::Internal(format!("export_updates_since: {e}")))?;
    let full = export_all_updates(&recon.doc)
        .map_err(|e| SimError::Internal(format!("export_all_updates: {e}")))?;
    let end_vv = encode_version_vector(&recon.doc);
    let _ = save_history_checkpoint_cas(
        db,
        &DocumentHistoryCheckpoint {
            app_kind: APP_KIND.to_owned(),
            local_id: local_id.to_owned(),
            snapshot: encode_base64(&full),
            end_version_vector: end_vv.clone(),
            revision: rev,
            updated_at: now_iso.to_owned(),
        },
        recon.checkpoint.as_ref().map(|c| c.revision.as_str()),
    )?;
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: format!("local:{update_id}"),
            app_kind: APP_KIND.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&delta),
            created_at: now_iso.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id,
                rekey_count: 0,
                partial: Some(PartialVersionRange {
                    start_version_vector: before_vv,
                    end_version_vector: end_vv.clone(),
                }),
            },
        }],
    )?;
    row.snapshot_end_version = end_vv.clone();
    row.pending_base_version = Some(end_vv);
    row.updated_at = now_iso.to_owned();
    upsert_document(db, &row)?;
    Ok(())
}

fn extract_peer_claim_entry(
    dev: &mut crate::app_device::AppDevice,
    local_id: &str,
    required_substr: &str,
) -> Result<(u64, String), SimError> {
    let db = dev.database()?;
    let recon = reconstruct_document_from_storage(db, APP_KIND, local_id, 1)?;
    let meta = recon.doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    recon
        .doc
        .oplog_vv()
        .keys()
        .copied()
        .find_map(|p| {
            let key = peer_claim_metadata_key(p);
            match meta.get(&key) {
                Some(ValueOrContainer::Value(LoroValue::String(s)))
                    if s.contains(required_substr) =>
                {
                    Some((p, (*s).clone()))
                }
                _ => None,
            }
        })
        .ok_or_else(|| SimError::Internal(format!("missing PeerClaim in {local_id}")))
}

fn find_document_folder_id(
    dev: &mut crate::app_device::AppDevice,
    document_id: &str,
) -> Result<String, SimError> {
    let db = dev.database()?;
    if let Ok(links) =
        tearleads_client::repos::documents::list_document_container_links(db, document_id)
        && let Some(first) = links.into_iter().next()
    {
        return Ok(first);
    }
    let res = db.exec(&tearleads_client::ports::SqlQuery {
        sql: r#"SELECT container_id FROM "document_container_projection" WHERE document_id = ?1 LIMIT 1"#.to_owned(),
        bindings: vec![tearleads_client::ports::SqlValue::Text(document_id.to_owned())],
    })?;
    match res.rows[0].columns.get("container_id") {
        Some(tearleads_client::ports::SqlValue::Text(s)) => Ok(s.clone()),
        _ => Err(SimError::Internal("missing folder_id".to_owned())),
    }
}

fn make_forged_claim_json(doc_id: &str, peer_id: u64, author_user_id: &str) -> String {
    encode_signed_document_peer_claim(&SignedDocumentPeerClaim {
        payload: DocumentPeerClaimPayload {
            author_device_id: device_signer_name(
                "99999999-9999-4999-8999-999999999999",
                &"9".repeat(64),
            )
            .unwrap(),
            author_key_fingerprint: "0".repeat(64),
            author_user_id: author_user_id.to_owned(),
            document_id: doc_id.to_owned(),
            peer_id: peer_id.to_string(),
            peer_salt: "forged-salt".to_owned(),
            signed_at: "2026-04-12T12:00:00Z".to_owned(),
            version: DOCUMENT_PEER_CLAIM_VERSION,
        },
        signature: "AAAA".to_owned(),
    })
    .unwrap()
}

fn build_claimed_peer_update(
    peer_id: u64,
    claim_json: &str,
    text: &str,
) -> Result<Vec<u8>, SimError> {
    let doc = tearleads_engine::crdt::create_document_with_peer_id(peer_id)
        .map_err(|e| SimError::Internal(format!("create_document_with_peer_id: {e}")))?;
    doc.get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(&peer_claim_metadata_key(peer_id), claim_json)
        .unwrap();
    doc.get_text("text").insert(0, text).unwrap();
    doc.commit();
    export_all_updates(&doc).map_err(|e| SimError::Internal(format!("export_all_updates: {e}")))
}

fn assert_text_blame_credits_users(
    dev: &mut crate::app_device::AppDevice,
    local_id: &str,
    expected_users: &[&str],
) -> Result<(), SimError> {
    let blame_resp: pb::InspectDocumentBlameResponse = dev.call(
        rpc!(Document, InspectDocumentBlame),
        &pb::InspectDocumentBlameRequest {
            local_id: local_id.to_owned(),
            app_kind: None,
            max_characters: None,
            stop_index: None,
        },
    )?;
    let text_blame = blame_resp
        .blame
        .expect("blame report")
        .text_blame
        .expect("text blame");
    assert_eq!(text_blame.writers.len(), expected_users.len());
    for uid in expected_users {
        assert!(
            text_blame.writers.iter().any(|w| w.writer_user_id == *uid),
            "expected writer {uid} in text blame: {:?}",
            text_blame.writers
        );
    }
    assert_eq!(text_blame.unattributed_character_count, 0);
    Ok(())
}

#[test]
fn relayed_peer_claim_with_tampered_metadata_preserves_author_and_credits_uploader()
-> Result<(), SimError> {
    let SharedNoteWorld {
        mut world,
        bob_uid,
        note_local,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_2B01, "RelayedClaim", "Genesis")?;
    let alice_uid = world.device(LAPTOP)?.user_id().to_owned();
    let phone_signer_id = device_signer_id(world.device(PHONE)?)?;

    // 1. Alice's PHONE goes offline and writes a local edit (embedding PHONE's ML-DSA-87 PeerClaim).
    world.device(PHONE)?.go_offline()?;
    world
        .device(PHONE)?
        .write_text_without_step(&doc_id, "Genesis\nOffline by Alice Phone")?;

    let phone_update_bytes = {
        let queued =
            list_queued_history_updates(world.device(PHONE)?.database()?, APP_KIND, &doc_id)?;
        assert_eq!(queued.len(), 1);
        decode_base64(&queued[0].update_data)
            .map_err(|e| SimError::Internal(format!("decode_base64: {e}")))?
    };
    let (phone_peer_id, _) =
        extract_peer_claim_entry(world.device(PHONE)?, &doc_id, &phone_signer_id)?;

    // 2. BOB_LAPTOP obtains PHONE's unsynced Loro update, overwrites PHONE's
    //    `metadata["peerClaim:<phone_peer>"]` LWW key with a WELL-FORMED forged
    //    SignedDocumentPeerClaim (matching peerId & documentId, bogus signature),
    //    and uploads the merged batch under Bob's WriteHeader!
    let claim_key = peer_claim_metadata_key(phone_peer_id);
    let forged_lww = make_forged_claim_json(&doc_id, phone_peer_id, "user-nonexistent-forger");
    queue_relayed_delta_on_device(
        world.device(BOB_LAPTOP)?,
        &doc_id,
        &phone_update_bytes,
        |doc| {
            doc.get_map(DOCUMENT_METADATA_MAP_KEY)
                .insert(&claim_key, forged_lww.as_str())
                .unwrap();
        },
    )?;
    world
        .device(BOB_LAPTOP)?
        .request_document_sync(&doc_id, &doc_id)?;
    world.device(BOB_LAPTOP)?.step()?;
    world.settle()?;

    assert_eq!(
        note_text(&mut world, LAPTOP, &note_local),
        "Genesis\nOffline by Alice Phone"
    );

    // 3. LAPTOP's incremental ledger must recover PHONE's PeerClaim via oplog
    //    fallback, classify PHONE's peer as Relayed (author=Alice/PHONE, uploader=Bob),
    //    and match verifyHistory 13-tuple parity on both LAPTOP and BOB_LAPTOP!
    let laptop_ledger = list_document_verified_attribution(
        world.device(LAPTOP)?.database()?,
        APP_KIND,
        &note_local,
    )?;
    let phone_peer_str = phone_peer_id.to_string();
    let relayed_span = laptop_ledger
        .iter()
        .find(|s| s.peer_id == phone_peer_str)
        .expect("PHONE's peer span must be in LAPTOP's attribution ledger");
    assert_eq!(
        relayed_span.authority_kind,
        AttributionAuthorityKind::Relayed
    );
    assert_eq!(relayed_span.writer_user_id, bob_uid);
    assert_eq!(relayed_span.author_user_id, alice_uid);
    assert_eq!(relayed_span.author_device_id, phone_signer_id);

    // Blame credits Alice for her authored Genesis text and Bob (the verified
    // WriteHeader uploader) for the relayed suffix — never letting a colluding
    // relayer spoof Alice's blame attribution via an unverified relayed payload.
    assert_text_blame_credits_users(world.device(LAPTOP)?, &note_local, &[&alice_uid, &bob_uid])?;

    // Incremental ledger matches verifyHistory 13-tuple parity!
    let verify_laptop = run_verify_history(&mut world, LAPTOP, &note_local, &doc_id)?;
    assert_eq!(verify_laptop["status"], "verified");
    assert_eq!(
        verify_report_to_parity(&verify_laptop),
        ledger_to_parity(&laptop_ledger)
    );
    let bob_ledger = list_document_verified_attribution(
        world.device(BOB_LAPTOP)?.database()?,
        APP_KIND,
        &doc_id,
    )?;
    assert_eq!(
        ledger_to_parity(&bob_ledger),
        ledger_to_parity(&laptop_ledger)
    );
    Ok(())
}

#[test]
fn revoked_device_historical_peer_claim_verifies_on_cold_pull_and_verify_history()
-> Result<(), SimError> {
    let SharedNoteWorld {
        mut world, doc_id, ..
    } = setup_shared_note_world(0xA771_2B02, "RevokedClaim", "Genesis")?;
    let alice_uid = world.device(LAPTOP)?.user_id().to_owned();
    let phone_uuid = world.device(PHONE)?.enrollment()?.device_id;
    let phone_signer_v1 = device_signer_id(world.device(PHONE)?)?;

    // 1. BOB_LAPTOP goes offline before PHONE writes and before PHONE is revoked.
    world.device(BOB_LAPTOP)?.go_offline()?;

    // 2. PHONE edits and syncs while active at Alice's UserDeviceState v1.
    world
        .device(PHONE)?
        .write_text(&doc_id, "Genesis\nWritten by PHONE before revocation")?;
    world.settle()?;

    // 3. LAPTOP revokes PHONE (advancing Alice's UserDeviceState chain to v2).
    world.device(PHONE)?.go_offline()?;
    world.device(LAPTOP)?.remove_device(&phone_uuid)?;
    world.settle()?;

    // 4. BOB_LAPTOP comes back online, pulls the document, and runs verifyHistory.
    //    Alice's historical v1 device key must still verify PHONE's historical PeerClaim!
    world.device(BOB_LAPTOP)?.go_online()?;
    world
        .device(BOB_LAPTOP)?
        .request_document_sync(&doc_id, &doc_id)?;
    world.settle()?;
    assert_eq!(
        note_text(&mut world, BOB_LAPTOP, &doc_id),
        "Genesis\nWritten by PHONE before revocation"
    );

    let bob_ledger = list_document_verified_attribution(
        world.device(BOB_LAPTOP)?.database()?,
        APP_KIND,
        &doc_id,
    )?;
    let phone_span = bob_ledger
        .iter()
        .find(|s| s.writer_device_id == phone_signer_v1)
        .expect("PHONE's historical span must be recorded on BOB_LAPTOP");
    assert_eq!(
        phone_span.authority_kind,
        AttributionAuthorityKind::Authored
    );
    assert_eq!(phone_span.author_user_id, alice_uid);
    assert_eq!(phone_span.author_device_id, phone_signer_v1);

    let verify_bob = run_verify_history(&mut world, BOB_LAPTOP, &doc_id, &doc_id)?;
    assert_eq!(verify_bob["status"], "verified");
    assert_eq!(
        verify_report_to_parity(&verify_bob),
        ledger_to_parity(&bob_ledger)
    );
    Ok(())
}

#[test]
fn cross_document_peer_claim_replay_is_refused_and_falls_back_to_uploader() -> Result<(), SimError>
{
    let SharedNoteWorld {
        mut world,
        bob_uid,
        doc_id: source_doc_id,
        ..
    } = setup_shared_note_world(0xA771_2B03, "CrossDocReplay", "Note A by Alice")?;

    let folder_id = find_document_folder_id(world.device(LAPTOP)?, &source_doc_id)?;
    let target_local = world
        .device(LAPTOP)?
        .create_note(&folder_id, "Note B base")?;
    world.settle()?;
    let target_doc_id = world
        .device(LAPTOP)?
        .server_document_id(&target_local)?
        .expect("target_doc_id");
    assert_ne!(source_doc_id, target_doc_id);

    let (alice_peer_a, alice_claim_a) =
        extract_peer_claim_entry(world.device(BOB_LAPTOP)?, &source_doc_id, "")?;
    let replayed_bytes = build_claimed_peer_update(alice_peer_a, &alice_claim_a, "Spoofed on B")?;
    queue_relayed_delta_on_device(
        world.device(BOB_LAPTOP)?,
        &target_doc_id,
        &replayed_bytes,
        |_| {},
    )?;
    world
        .device(BOB_LAPTOP)?
        .request_document_sync(&target_doc_id, &target_doc_id)?;
    world.device(BOB_LAPTOP)?.step()?;
    world.settle()?;

    // LAPTOP pulls Note B: replayed PeerClaim from Doc A MUST be rejected, so the
    // span falls back to Direct attributed to uploader Bob (author_user_id == "").
    let laptop_b_ledger = list_document_verified_attribution(
        world.device(LAPTOP)?.database()?,
        APP_KIND,
        &target_local,
    )?;
    let replayed_span = laptop_b_ledger
        .iter()
        .find(|s| s.peer_id == alice_peer_a.to_string())
        .expect("replayed peer span must exist in Note B ledger");
    assert_eq!(
        replayed_span.authority_kind,
        AttributionAuthorityKind::Direct
    );
    assert_eq!(replayed_span.writer_user_id, bob_uid);
    assert_eq!(replayed_span.author_user_id, "");

    let verify_b = run_verify_history(&mut world, LAPTOP, &target_local, &target_doc_id)?;
    assert_eq!(verify_b["status"], "verified");
    assert_eq!(
        verify_report_to_parity(&verify_b),
        ledger_to_parity(&laptop_b_ledger)
    );
    Ok(())
}

#[test]
fn unresolvable_peer_claim_author_terminates_and_commits_as_direct() -> Result<(), SimError> {
    let SharedNoteWorld {
        mut world,
        bob_uid,
        note_local,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_2B04, "UnresolvableClaim", "Genesis")?;

    // Collaborator Bob embeds a well-formed SignedDocumentPeerClaim naming a
    // nonexistent author user ID on an arbitrary peer and uploads it.
    let rogue_peer_404 = 888_424_242_u64;
    let rogue_peer_500 = 888_424_243_u64;
    let claim_404 = make_forged_claim_json(
        &doc_id,
        rogue_peer_404,
        "00000000-0000-4000-8000-000000000099",
    );
    let claim_500 = make_forged_claim_json(&doc_id, rogue_peer_500, "not-a-uuid");
    let bytes_404 = build_claimed_peer_update(rogue_peer_404, &claim_404, "404 claim ")?;
    let bytes_500 = build_claimed_peer_update(rogue_peer_500, &claim_500, "500 claim")?;
    queue_relayed_delta_on_device(world.device(BOB_LAPTOP)?, &doc_id, &bytes_404, |_| {})?;
    queue_relayed_delta_on_device(world.device(BOB_LAPTOP)?, &doc_id, &bytes_500, |_| {})?;
    world
        .device(BOB_LAPTOP)?
        .request_document_sync(&doc_id, &doc_id)?;
    world.device(BOB_LAPTOP)?.step()?;

    // LAPTOP pulls the page: neither a 404 nonexistent UUID nor a 500 malformed
    // `authorUserId` ("not-a-uuid") may spin or abort pull or verifyHistory.
    world.settle()?;

    let laptop_ledger = list_document_verified_attribution(
        world.device(LAPTOP)?.database()?,
        APP_KIND,
        &note_local,
    )?;
    for peer in [rogue_peer_404, rogue_peer_500] {
        let span = laptop_ledger
            .iter()
            .find(|s| s.peer_id == peer.to_string())
            .expect("rogue peer span must settle in LAPTOP ledger");
        assert_eq!(span.authority_kind, AttributionAuthorityKind::Direct);
        assert_eq!(span.writer_user_id, bob_uid);
        assert_eq!(span.author_user_id, "");
    }

    let verify_laptop = run_verify_history(&mut world, LAPTOP, &note_local, &doc_id)?;
    assert_eq!(verify_laptop["status"], "verified");
    assert_eq!(
        verify_report_to_parity(&verify_laptop),
        ledger_to_parity(&laptop_ledger)
    );
    Ok(())
}
