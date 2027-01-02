//! Direct negative security tests for `DetachRemovedSlotsStep` and
//! `GroupPolicyWarmupStep` (`step_attach_detach`, `step_policy_warmup`).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::intent_ops::{
    delete_local_intent_by_lane_subject, new_container_move_intent,
};
use tearleads_client::repos::intents::{LocalIntentLane, upsert_local_intent};
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_sqlite::NativeSqliteConnection;

use crate::test_support::{AttachmentTestFixture, TestRng};

use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    DocumentAttachmentSlotIntent, parse_document_attachments_list,
};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach_detach::DetachRemovedSlotsStep;
use crate::sync::steps::attach::step_attach_hydrate_download::{
    BlobDownloadMode, HydrateDownloadLimits, advance_blob_download,
};
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::steps::step_http::SyncStepProgress;
use crate::sync::steps::step_machine_attach_security_tests::{
    SEC_ENV, sec_deps, sec_json_resp, seed_loro_doc,
};
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_doc_fixture,
};
use crate::sync::{artifact_from_json, hex_lower};

#[test]
fn step_attach_detach_rejects_bad_ack_and_org_change_restoring_slot_states() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let (org_1, org_2) = (
        "11111111-2222-4333-8444-555555555555",
        "22222222-3333-4444-8555-666666666666",
    );
    let (uid, did, doc_id) = (
        "44444444-5555-4666-8777-888888888888",
        "55555555-6666-4777-8888-999999999999",
        "33333333-4444-4555-8666-777777777777",
    );
    let actor1 = TestActor::new(55, org_1, uid, did);
    let actor2 = TestActor::new(55, org_2, uid, did);
    let mut rng = TestRng(0x24);
    let (org2_batch, _, _) =
        build_stale_ancestor_doc_fixture(&mut rng, &actor2, org_2, doc_id, false);
    seed_loro_doc(&mut db, "loc-det", doc_id, &[]);
    record_attachment_slots(
        &mut db,
        "note",
        "loc-det",
        doc_id,
        &["slot-rm".to_owned()],
        SEC_ENV.now_iso,
    )
    .unwrap();

    let fx = AttachmentTestFixture::new(&mut rng);
    let mut access = fx.access(&"a".repeat(64), &"b".repeat(64));
    access.organization_id = org_1.to_owned();
    let list_body = json!({ "attachments": [{
        "bindingId": "bind-rm", "blobId": "blob-rm", "slotId": "slot-rm",
        "documentManifestHash": "a".repeat(64), "bindingEvent": {}, "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "contentKeyBundle": { "contentKeyEpoch": 1 },
    }] });
    let mut exec =
        DefaultSyncLaneExecutor::new(actor1.author.clone(), actor1.caller_keys, "note", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(uid, did, &actor1.signer_fp),
        actor1.author.signer_public_key.clone(),
    )
    .unwrap();
    let mut held = HeldProjectionCitations::default();
    let mut warmed = StringSet::new();
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);

    // While a move of the folder waits, nothing is asked and the slot is kept for later.
    let now = SEC_ENV.now_iso;
    replace_document_container_links(deps.storage, doc_id, &["ctr-1"], now).unwrap();
    let (id, at) = ("move".to_owned(), now.to_owned());
    let waiting =
        new_container_move_intent(&id, "ctr-1", "ctr-2", "ctr-0".to_owned(), false, at, now);
    upsert_local_intent(deps.storage, &waiting).unwrap();
    let mut waits = DetachRemovedSlotsStep::new(
        "loc-det".to_owned(),
        doc_id.to_owned(),
        Value::Null,
        access.clone(),
    );
    let done = waits.step(&mut deps, None, &mut warmed).unwrap();
    assert!(matches!(done, SyncStepProgress::Done(_)));
    assert_eq!(waits.outgoing(), OutgoingWrites::HeldByMove);
    assert!(deps.exec.has_removed_slot_states(doc_id));
    let lane = LocalIntentLane::ContainerMove;
    assert!(delete_local_intent_by_lane_subject(deps.storage, lane, "ctr-1").unwrap());

    // A) Bad detach ack fails and restores removed_slot_states.
    let mut step_a = DetachRemovedSlotsStep::new(
        "loc-det".to_owned(),
        doc_id.to_owned(),
        Value::Null,
        access.clone(),
    );
    let _ = step_a.step(&mut deps, None, &mut warmed).unwrap();
    let _ = step_a
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &list_body))),
            &mut warmed,
        )
        .unwrap();
    let bad_ack = json!({
        "bindingId": "wrong", "blobId": "blob-rm", "documentId": doc_id,
        "slotId": "slot-rm", "eventHash": "f".repeat(64),
    });
    let err_a = step_a
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &bad_ack))),
            &mut warmed,
        )
        .unwrap_err();
    assert!(
        err_a
            .to_string()
            .contains("attachment detach response did not match request"),
        "unexpected detach error: {err_a}"
    );
    assert!(deps.exec.has_removed_slot_states(doc_id));

    // B) 409 stale refresh changing organizationId fails and restores removed_slot_states.
    let mut step_b =
        DetachRemovedSlotsStep::new("loc-det".to_owned(), doc_id.to_owned(), Value::Null, access);
    let _ = step_b.step(&mut deps, None, &mut warmed).unwrap();
    let _ = step_b
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &list_body))),
            &mut warmed,
        )
        .unwrap();
    let stale_409 = json!({ "code": "attachment_access_state_stale", "error": "stale" });
    let _ = step_b
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(409, &stale_409))),
            &mut warmed,
        )
        .unwrap();
    let err_b = step_b
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &org2_batch))),
            &mut warmed,
        )
        .unwrap_err();
    assert!(
        err_b
            .to_string()
            .contains("detach document organization changed across projection refresh")
    );
    assert!(deps.exec.has_removed_slot_states(doc_id));
}

#[test]
fn step_policy_warmup_rejects_unchanged_and_tampered_member_envelopes_root() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let mut rng = TestRng(0x25);
    let actor = TestActor::new(66, "org-1", "alice", "dev-1");
    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys, "note", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new("alice", "root", &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    let mut held = HeldProjectionCitations::default();
    let mut warmed = StringSet::new();

    // Build signed 2-state group policy chain (v1 -> v2) so v1 requires historical envelopes fetch.
    let sign_state = |ver: u64, key_epoch: u64, prev: Option<&str>, seed: u8| {
        let (gpk, gsk) = ml_kem1024_keygen(&[seed; 64]).unwrap();
        let (gfp, gb64) = (
            hex_lower(&sha256_bytes(&gpk)),
            encode_canonical_base64(&gpk),
        );
        let wrapped = wrap_dek(
            &gsk,
            &[DekRecipient {
                public_key: &actor.target.public_key,
                encapsulation_seed: &[seed; 32],
            }],
        )
        .unwrap();
        let proj = json!([{
            "userId": "alice", "role": "admin", "identityBundleFingerprint": "a".repeat(64),
        }]);
        let grants = json!([]);
        let envs = json!([{
            "userId": "alice", "userKeyEpoch": 1,
            "userDeviceStateHash": actor.target.user_device_state_hash,
            "memberKeyFingerprint": actor.target.key_fingerprint,
            "kemCipherText": encode_canonical_base64(&wrapped[0].kem_ciphertext),
            "wrappedKey": encode_canonical_base64(&wrapped[0].wrapped_key),
        }]);
        let root_of = |v: &Value,
                       lbl: &str,
                       f: fn(
            tearleads_core::keying::JsValue<'_>,
        ) -> tearleads_core::keying::KeyingResult<[u8; 32]>| {
            let art = artifact_from_json(v).unwrap();
            hex_lower(&read_artifact(Some(&art), lbl, f).unwrap().unwrap())
        };
        let ct = format!("enc-v{ver}");
        let mut st = json!({
            "principalType": "group", "principalId": "grp-1", "version": ver, "prevStateHash": prev,
            "keyEpoch": key_epoch, "encapsulationPublicKey": gb64, "keyFingerprint": gfp,
            "membershipMode": "projection",
            "membershipRoot": root_of(&proj, "m", principal_membership_root),
            "memberEnvelopesRoot": root_of(&envs, "e", principal_member_envelopes_root),
            "projectionRoot": root_of(&proj, "p", principal_projection_root),
            "grantRoot": root_of(&grants, "g", principal_container_grant_root),
            "payloadCiphertextHash": hex_lower(&principal_state_payload_ciphertext_hash(&ct)),
            "memberCount": 1, "grantCount": 0, "externalAuthority": Value::Null,
            "signedAt": "2026-04-07T00:00:00.000Z", "signerDeviceId": "root",
            "signerUserId": "alice", "signerUserKeyFingerprint": actor.signer_fp,
        });
        let art = artifact_from_json(&st).unwrap();
        let (frame, sh) = read_artifact(Some(&art), "st", |v| {
            let p = PrincipalState::normalize(v)?;
            Ok((p.frame(), hex_lower(&p.hash())))
        })
        .unwrap()
        .unwrap();
        let sig = ml_dsa87_sign(&frame, &actor.author.signer_secret_key, &[], &[], true).unwrap();
        st["signature"] = Value::String(encode_canonical_base64(&sig));
        st["stateHash"] = Value::String(sh.clone());
        (st, sh, gfp, proj, grants, envs, ct)
    };
    let (st1, sh1, fp1, proj1, grants1, _, _) = sign_state(1, 1, None, 0x71);
    let (st2, sh2, _, proj2, grants2, envs2, ct2) = sign_state(2, 2, Some(&sh1), 0x72);
    let bundle = json!({
        "currentState": st2, "currentPayload": { "ciphertext": ct2 },
        "currentProjection": proj2, "currentGrants": grants2,
        "currentMemberEnvelopes": {
            "principalType": "group", "principalId": "grp-1", "epoch": 2,
            "stateHash": sh2, "envelopes": envs2,
        },
        "previousStates": [{ "state": st1, "projection": proj1, "grants": grants1 }],
    });
    let citing_proj = json!({
        "path": [{
            "state": {
                "organizationId": "org-1",
                "referencedPrincipalHeads": [{
                    "principalType": "group", "principalId": "grp-1",
                    "version": 1, "keyEpoch": 1, "stateHash": sh1, "keyFingerprint": fp1,
                }],
            },
        }],
    });
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);

    // A) unchanged: true on unconditional fetch is rejected.
    let mut step_a = GroupPolicyWarmupStep::for_projection(&deps, &citing_proj);
    let _ = step_a.step(&mut deps, None, &mut warmed).unwrap();
    let err_a = step_a
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &json!({ "unchanged": true })))),
            &mut warmed,
        )
        .unwrap_err();
    assert!(err_a.to_string().contains("unchanged: true"));

    // B) Tampered historical member-envelopes (empty vs non-empty v1 memberEnvelopesRoot) is rejected.
    let mut step_b = GroupPolicyWarmupStep::for_projection(&deps, &citing_proj);
    let _ = step_b.step(&mut deps, None, &mut warmed).unwrap();
    let SyncStepProgress::NeedHttp(env_req) = step_b
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &bundle))),
            &mut warmed,
        )
        .unwrap()
    else {
        panic!("expected historical member-envelopes request");
    };
    assert!(env_req.url.contains("/policy/member-envelopes?stateHash="));
    let tampered_envs = sec_json_resp(
        200,
        &json!({
            "principalType": "group", "principalId": "grp-1", "epoch": 1,
            "stateHash": sh1, "envelopes": [],
        }),
    );
    let err_b = step_b
        .step(&mut deps, Some(Ok(tampered_envs)), &mut warmed)
        .unwrap_err();
    assert!(
        err_b.to_string().contains("memberEnvelopesRoot") || err_b.to_string().contains("root")
    );
}

#[test]
fn step_attach_hydrate_download_rejects_tampered_ciphertext_and_headers() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    let mut rng = TestRng(0x22);
    let actor = TestActor::new(22, "org-1", "alice", "dev-1");
    let mut exec = DefaultSyncLaneExecutor::new(actor.author, actor.caller_keys, "note", 1);
    let mut held = HeldProjectionCitations::default();
    let deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);
    let ct = b"0123456789abcdef".to_vec();
    let ct_sha = hex_lower(&sha256_bytes(&ct));
    let mut slot = DocumentAttachmentSlotIntent {
        slot_id: "slot-1".to_owned(),
        mime_type: None,
        content_sha256: "a".repeat(64),
        max_encrypted_bytes: None,
    };
    let mut binding = BlobAttachmentSummaryWire {
        binding_id: "bind-1".to_owned(),
        blob_id: "blob-1".to_owned(),
        slot_id: "slot-1".to_owned(),
        previous_binding_id: None,
        document_manifest_hash: "a".repeat(64),
        binding_event: Value::Null,
        write_header: json!({ "ciphertextHash": ct_sha }),
        blob_kek_targets: Value::Null,
        write_authorization: Value::Null,
        content_key_bundle: Value::Null,
        content_key_epoch: 1,
        bytes_missing: false,
    };
    let desc = BlobDownloadDescriptorWire {
        blob_id: "blob-1".to_owned(),
        byte_length: 16,
        sha256: ct_sha,
        source: BlobDownloadSourceWire::Api,
    };
    let limits = HydrateDownloadLimits::default();
    let raw = |body: Vec<u8>, hdr: Option<(&str, String)>| HttpResponse {
        status: 200,
        headers: hdr
            .into_iter()
            .map(|(n, v)| HttpHeader {
                name: n.to_owned(),
                value: v,
            })
            .collect(),
        body,
    };
    let mut flipped = ct.clone();
    flipped[0] ^= 0xff;
    for (resp, needle) in [
        (raw(vec![1; 8], None), "byte length mismatch"),
        (
            raw(
                ct.clone(),
                Some(("X-Tearleads-Blob-Sha256", "f".repeat(64))),
            ),
            "X-Tearleads-Blob-Sha256 mismatch",
        ),
        (raw(flipped, None), "sha256 mismatch"),
    ] {
        let msg = advance_blob_download(
            &deps,
            limits,
            &slot,
            &binding,
            &desc,
            BlobDownloadMode::SingleGet,
            resp,
        )
        .err()
        .unwrap()
        .to_string();
        assert!(msg.contains(needle), "expected '{needle}', got '{msg}'");
    }
    binding.write_header = json!({ "ciphertextHash": "e".repeat(64) });
    let msg = advance_blob_download(
        &deps,
        limits,
        &slot,
        &binding,
        &desc,
        BlobDownloadMode::SingleGet,
        raw(ct.clone(), None),
    )
    .err()
    .unwrap()
    .to_string();
    assert!(msg.contains("ciphertextHash does not match"));
    slot.max_encrypted_bytes = Some(8);
    let msg = advance_blob_download(
        &deps,
        limits,
        &slot,
        &binding,
        &desc,
        BlobDownloadMode::SingleGet,
        raw(ct, None),
    )
    .err()
    .unwrap()
    .to_string();
    assert!(msg.contains("exceeds max expected encrypted bytes"));
    slot.max_encrypted_bytes = None;
    let ranged = BlobDownloadMode::Ranged {
        url: "https://r2.example/b".to_owned(),
        assembled: vec![0; 8],
        next_offset: 8,
        expected_end: 15,
    };
    let msg = advance_blob_download(
        &deps,
        limits,
        &slot,
        &binding,
        &desc,
        ranged,
        raw(vec![0; 8], None),
    )
    .err()
    .unwrap()
    .to_string();
    assert!(msg.contains("expected HTTP 206"));

    // Duplicate slotId entries in GET /documents/{id}/attachments must fail closed.
    let dup_item = json!({
        "bindingId": "b1", "blobId": "bl1", "slotId": "slot-dup",
        "documentManifestHash": "a".repeat(64), "bindingEvent": {}, "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "contentKeyBundle": { "contentKeyEpoch": 1 },
    });
    let dup_err = parse_document_attachments_list(&json!({ "attachments": [dup_item, dup_item] }))
        .unwrap_err();
    assert!(dup_err.to_string().contains("duplicate slotId"));
}
