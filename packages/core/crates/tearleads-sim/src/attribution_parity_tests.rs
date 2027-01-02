//! Dishonest-API parity tests for the local-first verified attribution ledger
//! (`document_verified_attribution`) vs `verifyHistory`, offline reads,
//! `local_uncommitted` upgrades, and post-void valid-carrier crediting.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, LocalUncommittedAuthor, VerifiedAttributionSpan,
    list_document_verified_attribution,
};
use tearleads_client::repos::verdicts::list_final_void_update_ids;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::sync::crypto_records::{
    compute_content_record_nonce_domain_hash, compute_document_content_record_ciphertext_hash,
    compute_document_content_record_metadata_hash,
};
use tearleads_engine::sync::document_attribution::read_document_attribution_ledger;
use tearleads_engine::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use tearleads_engine::sync::document_write::{
    WriteHeaderSignInput, random_uuid_v4, sign_write_header,
};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;

use crate::AppWorld;
use crate::app_device::{APP_KIND, AppDevice};
use crate::app_mutation_tests::{BOB_LAPTOP, note_text};
use crate::app_rpc::rpc;
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::attribution::ledger_test_support::{assert_history_matches, ledger_of};
use crate::attribution_lost_ack_parity_tests::{SharedNoteWorld, setup_shared_note_world};
use crate::error::SimError;
use crate::server_types::SimCommittedDocUpdate;

/// Canonical 13-tuple comparing `document_verified_attribution` against `verifyHistory`.
pub(crate) type ParityRow = [String; 13];

pub(crate) fn ledger_to_parity(spans: &[VerifiedAttributionSpan]) -> Vec<ParityRow> {
    spans
        .iter()
        .filter(|s| s.authority_kind.is_verified())
        .map(|s| {
            [
                s.peer_id.clone(),
                s.start_counter.to_string(),
                s.end_counter.to_string(),
                s.update_id.clone(),
                s.writer_user_id.clone(),
                s.writer_device_id.clone(),
                s.writer_key_fingerprint.clone(),
                s.author_user_id.clone(),
                s.author_device_id.clone(),
                s.author_key_fingerprint.clone(),
                s.authority_kind.as_str().to_owned(),
                s.signed_at.clone(),
                s.server_created_at.clone(),
            ]
        })
        .collect()
}

pub(crate) fn verify_report_to_parity(report: &Value) -> Vec<ParityRow> {
    let f = |r: &Value, k: &str| r[k].as_str().unwrap().to_owned();
    let opt = |r: &Value, k: &str| r.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    report["ranges"]
        .as_array()
        .expect("verifyHistory ranges array")
        .iter()
        .map(|r| {
            [
                f(r, "peerId"),
                r["startCounter"].as_i64().unwrap().to_string(),
                r["endCounter"].as_i64().unwrap().to_string(),
                f(r, "updateId"),
                f(r, "writerUserId"),
                f(r, "writerDeviceId"),
                f(r, "writerKeyFingerprint"),
                opt(r, "authorUserId"),
                opt(r, "authorDeviceId"),
                opt(r, "authorKeyFingerprint"),
                f(r, "authorityKind"),
                f(r, "signedAt"),
                f(r, "createdAt"),
            ]
        })
        .collect()
}

pub(crate) fn run_verify_history(
    world: &mut AppWorld,
    device_name: &str,
    local_id: &str,
    document_id: &str,
) -> Result<Value, SimError> {
    request_verify_history(world.device(device_name)?, local_id, document_id)?;
    world.settle()?;
    take_verify_report(world.device(device_name)?)?
        .ok_or_else(|| SimError::Internal("missing verifyDocumentHistory result".to_owned()))
}

/// Starts `verifyHistory` of a note, and drops the results of earlier requests.
pub(crate) fn request_verify_history(
    dev: &mut AppDevice,
    local_id: &str,
    document_id: &str,
) -> Result<(), SimError> {
    let _ = dev.take_remote_workflow_results();
    let mut req = pb::RemoteContainerMutationRequest::default();
    req.operation = pb::RemoteContainerMutationOperation::VerifyDocumentHistory.into();
    req.local_id = Some(local_id.to_owned());
    req.document_id = Some(document_id.to_owned());
    req.app_kind = Some(APP_KIND.to_owned());
    let _ = dev.sync_call(rpc!(RemoteWorkflow, RemoteContainerMutation), &req)?;
    Ok(())
}

/// The report of `verifyHistory`, if it is finished.
pub(crate) fn take_verify_report(dev: &mut AppDevice) -> Result<Option<Value>, SimError> {
    let Some(found) = dev
        .take_remote_workflow_results()
        .into_iter()
        .find(|r| r.operation == "verifyDocumentHistory")
    else {
        return Ok(None);
    };
    assert!(
        found.ok,
        "verifyDocumentHistory failed: {:?}",
        found.data_json
    );
    serde_json::from_str(found.data_json.as_deref().unwrap_or(""))
        .map(Some)
        .map_err(|e| SimError::Internal(format!("invalid verifyHistory json: {e}")))
}

pub(crate) fn device_signer_id(dev: &mut AppDevice) -> Result<String, SimError> {
    let enrollment = dev.enrollment()?;
    device_signer_name(&enrollment.device_id, &enrollment.chain_state_hash)
        .ok_or_else(|| SimError::Internal("invalid device_signer_name".to_owned()))
}

fn read_offline_ledger(
    dev: &mut AppDevice,
    local_id: &str,
) -> Result<Vec<VerifiedAttributionSpan>, SimError> {
    let enrollment = dev.enrollment()?;
    let keys = decode_enrollment_keys(&enrollment)
        .map_err(|e| SimError::Internal(format!("decode_enrollment_keys: {e}")))?;
    let signing_fp = hex_lower(&sha256_bytes(&keys.signing_public_key));
    let signer_did = device_signer_name(&enrollment.device_id, &enrollment.chain_state_hash)
        .ok_or_else(|| SimError::Internal("invalid device_signer_name".to_owned()))?;
    let author = LocalUncommittedAuthor {
        writer_user_id: dev.user_id().to_owned(),
        writer_device_id: signer_did,
        writer_key_fingerprint: signing_fp,
    };
    let peer_seed = dev.peer_seed.clone();
    let user_id = dev.user_id().to_owned();
    let db = dev.database()?;
    let row = tearleads_client::repos::documents::get_document(db, APP_KIND, local_id)?;
    let own_peer = tearleads_engine::sync::peer_claim::derive_peer_id_with_optional_key(
        &tearleads_engine::sync::peer_claim::PeerIdDerivationInput {
            runtime_seed: Some(&peer_seed),
            base_peer_id: 1,
            user_id: Some(&user_id),
            app_kind: APP_KIND,
            local_id,
            document_id: row.as_ref().and_then(|r| r.document_id.as_deref()),
            recovery_document_id: row.as_ref().and_then(|r| r.recovery_document_id.as_deref()),
            peer_salt: row.as_ref().and_then(|r| r.peer_salt.as_deref()),
            device_signing_public_key: Some(&keys.signing_public_key),
        },
    )
    .ok();
    Ok(read_document_attribution_ledger(
        db, APP_KIND, local_id, own_peer, &author,
    )?)
}

/// Crafts a signed update from `signer_dev` overclaiming `victim_wire`'s spans with corrupt ciphertext.
fn craft_signed_voided_overclaim(
    signer_dev: &mut AppDevice,
    doc_id: &str,
    victim_wire: &Value,
    now_iso: &str,
) -> Result<SimCommittedDocUpdate, SimError> {
    let enrollment = signer_dev.enrollment()?;
    let keys = decode_enrollment_keys(&enrollment)
        .map_err(|e| SimError::Internal(format!("decode_enrollment_keys: {e}")))?;
    let signing_fp = hex_lower(&sha256_bytes(&keys.signing_public_key));
    let signer_did = device_signer_name(&enrollment.device_id, &enrollment.chain_state_hash)
        .ok_or_else(|| SimError::Internal("invalid device_signer_name".to_owned()))?;
    let update_id = random_uuid_v4(&mut signer_dev.rng)?;

    let start_vv = victim_wire["partialStartVersionVector"].as_str().unwrap();
    let end_vv = victim_wire["partialEndVersionVector"].as_str().unwrap();
    let dep_vv = victim_wire["dependencyVersionVector"].as_str().unwrap();
    let plaintext_hash = victim_wire["plaintextHash"].as_str().unwrap();
    let wh = &victim_wire["writeHeader"];
    let org_id = wh["organizationId"].as_str().unwrap();
    let access_manifest_hash = wh["accessManifestHash"].as_str().unwrap();
    let target_hash = wh["targetHash"].as_str().unwrap();
    let content_key_epoch = u32::try_from(wh["contentKeyEpoch"].as_u64().unwrap()).unwrap();
    let dep_hashes: Vec<String> = wh["dependencyManifestHashes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    let nonce_domain_hash = compute_content_record_nonce_domain_hash(
        1,
        org_id,
        "document",
        doc_id,
        content_key_epoch,
        &update_id,
    )?;
    let metadata_hash = compute_document_content_record_metadata_hash(
        doc_id,
        &update_id,
        start_vv,
        end_vv,
        dep_vv,
        plaintext_hash,
    )?;

    let mut env: Value = serde_json::from_str(victim_wire["encryptedData"].as_str().unwrap())
        .expect("victim encryptedData JSON envelope");
    let raw_ct_b64 = env["ciphertext"].as_str().unwrap();
    let mut raw_ct = decode_canonical_base64(raw_ct_b64).expect("victim ciphertext base64");
    raw_ct[0] ^= 0xff;
    env["ciphertext"] = Value::String(encode_canonical_base64(&raw_ct));
    env["contentRecordId"] = Value::String(update_id.clone());
    env["nonceDomainHash"] = Value::String(nonce_domain_hash.clone());
    env["metadataHash"] = Value::String(metadata_hash.clone());
    let tampered_ct = serde_json::to_string(&env).expect("re-serialize tampered envelope");
    let ciphertext_hash = compute_document_content_record_ciphertext_hash(&tampered_ct);

    let signer_user_id = signer_dev.user_id().to_owned();
    let signed_hdr = sign_write_header(
        &mut signer_dev.rng,
        &WriteHeaderSignInput {
            organization_id: org_id,
            object_kind: "document",
            object_id: doc_id,
            access_manifest_hash,
            content_key_epoch,
            target_hash,
            content_record_id: &update_id,
            nonce_domain_hash: &nonce_domain_hash,
            metadata_hash: &metadata_hash,
            ciphertext_hash: &ciphertext_hash,
            dependency_manifest_hashes: &dep_hashes,
            writer_user_id: &signer_user_id,
            writer_device_id: &signer_did,
            writer_public_key: &keys.signing_public_key,
            signed_at: now_iso,
        },
        &keys.signing_secret_key,
    )?;

    let wire_json = serde_json::json!({
        "id": update_id,
        "documentId": doc_id,
        "accessEpoch": content_key_epoch,
        "authorFingerprint": signing_fp,
        "createdAt": now_iso,
        "dependencyVersionVector": dep_vv,
        "partialStartVersionVector": start_vv,
        "partialEndVersionVector": end_vv,
        "plaintextHash": plaintext_hash,
        "encryptedData": tampered_ct,
        "writeHeader": signed_hdr.header_json,
    });
    Ok(SimCommittedDocUpdate {
        lsn: 0,
        update_id,
        wire_json,
        writer_user_id: signer_dev.user_id().to_owned(),
        writer_device_id: enrollment.device_id,
    })
}

#[test]
fn incremental_ledger_matches_verify_history_offline_reads_and_local_uncommitted_upgrade()
-> Result<(), SimError> {
    let SharedNoteWorld {
        mut world,
        bob_uid,
        note_local,
        doc_id,
        alice_laptop_did,
    } = setup_shared_note_world(0xA771_0001, "Provenance", "Initial line by Alice")?;
    let alice_uid = world.device(LAPTOP)?.user_id().to_owned();
    let bob_device_id = device_signer_id(world.device(BOB_LAPTOP)?)?;

    // Offline read on Bob: zero network traffic, Alice's verified Direct span is durable.
    world.device(BOB_LAPTOP)?.go_offline()?;
    let req_mark = world.mark_requests()?;
    let bob_offline = read_offline_ledger(world.device(BOB_LAPTOP)?, &doc_id)?;
    assert_eq!(bob_offline.len(), 1);
    assert_eq!(
        bob_offline[0].authority_kind,
        AttributionAuthorityKind::Authored
    );
    assert_eq!(bob_offline[0].author_user_id, alice_uid);
    assert_eq!(bob_offline[0].author_device_id, alice_laptop_did);
    assert_eq!(bob_offline[0].writer_user_id, alice_uid);
    assert_eq!(bob_offline[0].writer_device_id, alice_laptop_did);

    // 2. While offline, Bob edits locally -> own-peer counters immediately show as `local_uncommitted`.
    world
        .device(BOB_LAPTOP)?
        .write_text_without_step(&doc_id, "Initial line by Alice\nOffline line by Bob")?;
    let bob_with_uncommitted = read_offline_ledger(world.device(BOB_LAPTOP)?, &doc_id)?;
    let local_spans: Vec<&VerifiedAttributionSpan> = bob_with_uncommitted
        .iter()
        .filter(|s| s.authority_kind == AttributionAuthorityKind::LocalUncommitted)
        .collect();
    assert_eq!(local_spans.len(), 1);
    assert_eq!(local_spans[0].writer_user_id, bob_uid);
    assert_eq!(local_spans[0].writer_device_id, bob_device_id);
    assert!(
        world
            .server()?
            .requests
            .since(req_mark, BOB_LAPTOP)
            .is_empty(),
        "offline reads and local edits must issue zero HTTP requests"
    );

    // 3. Bob comes online and syncs -> SimServer filters Bob's own update out of
    //    `updates` via `localVersionVector` and returns its server timestamp in
    //    `acceptedOutgoingUpdateCreatedAt`; push-ack upgrades Bob's span to Direct.
    let push_mark = world.mark_requests()?;
    world.device(BOB_LAPTOP)?.go_online()?;
    world.settle()?;
    assert!(
        world
            .server()?
            .requests
            .since(push_mark, BOB_LAPTOP)
            .iter()
            .any(|r| r.route == "POST /documents/:documentId/sync")
    );
    let bob_persisted = ledger_of(&mut world, BOB_LAPTOP, &doc_id)?;
    assert!(
        bob_persisted
            .iter()
            .all(|s| s.authority_kind == AttributionAuthorityKind::Authored)
    );
    let bob_own = bob_persisted
        .iter()
        .find(|s| s.writer_user_id == bob_uid && s.writer_device_id == bob_device_id)
        .expect("Bob's device must persist its own verified span on push-ack");
    assert_ne!(bob_own.server_created_at, "");

    assert_all_devices_match_verify_history(&mut world, &note_local, &doc_id, 2)
}

pub(crate) fn assert_all_devices_match_verify_history(
    world: &mut AppWorld,
    note_local: &str,
    doc_id: &str,
    expected_len: usize,
) -> Result<(), SimError> {
    let verify_laptop = run_verify_history(world, LAPTOP, note_local, doc_id)?;
    let verify_bob = run_verify_history(world, BOB_LAPTOP, doc_id, doc_id)?;
    assert_eq!(verify_laptop["status"], "verified");
    assert_eq!(verify_bob["status"], "verified");
    let expected = verify_report_to_parity(&verify_laptop);
    assert_eq!(expected.len(), expected_len);
    assert_eq!(verify_report_to_parity(&verify_bob), expected);
    for (dev_name, local_id) in [(LAPTOP, note_local), (PHONE, doc_id), (BOB_LAPTOP, doc_id)] {
        let persisted = ledger_of(world, dev_name, local_id)?;
        assert_eq!(
            ledger_to_parity(&persisted),
            expected,
            "ledger on {dev_name} diverged"
        );
    }
    Ok(())
}

#[test]
fn dishonest_api_post_void_valid_carrier_credited_and_forged_header_leaves_ledger_untainted()
-> Result<(), SimError> {
    let SharedNoteWorld {
        mut world,
        bob_uid,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_0002, "VoidCredit", "Genesis")?;
    let bob_device_id = device_signer_id(world.device(BOB_LAPTOP)?)?;

    // Take PHONE offline so PHONE hasn't pulled Bob's upcoming update yet.
    world.device(PHONE)?.go_offline()?;

    // Bob commits a valid update carrying Bob's peer ops.
    world
        .device(BOB_LAPTOP)?
        .write_text(&doc_id, "Genesis\nBob valid edit")?;
    world.settle()?;

    // Dishonest server splices a signed voided overclaim from Alice RIGHT BEFORE Bob's valid update
    // claiming Bob's exact counter range with corrupt ciphertext.
    let bob_wire = {
        let srv = world.server()?;
        srv.documents
            .get(&doc_id)
            .expect("server doc")
            .updates
            .last()
            .expect("bob update")
            .wire_json
            .clone()
    };
    let bob_update_id = bob_wire["id"].as_str().unwrap().to_owned();
    let overclaim_id = splice_overclaim_before_last(&mut world, &doc_id, &bob_wire)?;

    // Bring PHONE online and sync: PHONE must void `overclaim_id` and automatically credit `bob_update_id`.
    world.device(PHONE)?.go_online()?;
    world.device(PHONE)?.sync_now()?;
    world.settle()?;
    assert_eq!(
        note_text(&mut world, PHONE, &doc_id),
        "Genesis\nBob valid edit"
    );

    let (phone_voids, phone_ledger) = {
        let db = world.device(PHONE)?.database()?;
        (
            list_final_void_update_ids(db, &doc_id, DOCUMENT_VERDICT_JUDGE)?,
            list_document_verified_attribution(db, APP_KIND, &doc_id)?,
        )
    };
    assert_eq!(phone_voids, vec![overclaim_id.clone()]);
    assert!(!phone_ledger.iter().any(|s| s.update_id == overclaim_id));
    let bob_span = phone_ledger
        .iter()
        .find(|s| s.update_id == bob_update_id)
        .expect("Bob's valid update behind voided overclaim must be credited automatically");
    assert_eq!(bob_span.writer_user_id, bob_uid);
    assert_eq!(bob_span.writer_device_id, bob_device_id);
    assert_eq!(bob_span.authority_kind, AttributionAuthorityKind::Authored);
    assert_eq!(bob_span.author_user_id, bob_uid);
    assert_eq!(bob_span.author_device_id, bob_device_id);

    // `verifyHistory` on PHONE must match PHONE's incremental ledger identically and report 1 void.
    let verify_phone =
        assert_history_matches(&mut world, PHONE, (&doc_id, &doc_id), &phone_ledger)?;
    assert_eq!(verify_phone["voidUpdateCount"], 1);

    // Dishonest server forging a WriteHeader signature on a subsequent pull leaves ledger untainted.
    world.device(PHONE)?.go_offline()?;
    world
        .device(BOB_LAPTOP)?
        .write_text(&doc_id, "Genesis\nBob valid edit\nSecond Bob edit")?;
    world.settle()?;
    world.server()?.faults.forge_pulled_write_headers = 1;
    world.device(PHONE)?.go_online()?;
    world
        .device(PHONE)?
        .request_document_sync(&doc_id, &doc_id)?;
    let _ = world.device(PHONE)?.deliver_pending_http()?;
    let ledger_after_forgery = ledger_of(&mut world, PHONE, &doc_id)?;
    assert_eq!(ledger_after_forgery, phone_ledger);
    Ok(())
}

fn splice_overclaim_before_last(
    world: &mut AppWorld,
    doc_id: &str,
    victim_wire: &Value,
) -> Result<String, SimError> {
    let mut spliced = craft_signed_voided_overclaim(
        world.device(LAPTOP)?,
        doc_id,
        victim_wire,
        "2026-04-10T00:02:00.000Z",
    )?;
    let overclaim_id = spliced.update_id.clone();
    let mut srv = world.server()?;
    spliced.lsn = srv.alloc_seq();
    let doc = srv.documents.get_mut(doc_id).expect("server doc");
    let insert_idx = doc.updates.len() - 1;
    doc.update_ids.insert(overclaim_id.clone());
    doc.updates.insert(insert_idx, spliced);
    Ok(overclaim_id)
}
