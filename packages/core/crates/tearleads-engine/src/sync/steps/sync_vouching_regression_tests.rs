//! Regression tests for Finding #1 (#4527): unvouched `PeerChainWarmupStep`
//! pinning in document pull, read-only history verification, and attachment
//! hydration.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names
)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::identity_pins::get_effective_user_identity_pin;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::crdt::document_shape::{
    DocumentAttachment, initialize_document_kind, set_document_text,
};
use crate::crdt::{create_document_with_peer_id, encode_base64, export_updates_since};
use crate::sync::tests::sync_container_test_helpers::{UserActor, make_root_plan, signer_keys_for};
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, TestRng, build_signed_attachment_summary_json,
    seed_document_stub,
};

use super::{
    SEC_ENV, fixture_exec, hydrate_doc_projection, sec_deps, sec_json_resp, seed_loro_doc,
};
use crate::sync::SyncError;
use crate::sync::attachments::prepare_blob_encryption;
use crate::sync::documents::document_sync_types::DocumentSyncUpdateWire;
use crate::sync::documents::document_write::{WriteHeaderSignInput, sign_write_header};
use crate::sync::hex_lower;
use crate::sync::keys::content_key_signer_fixture::{DOC, ORG, SIGNED_AT, document_made_in};
use crate::sync::keys::content_key_signer_folder::FIRST_KEY;
use crate::sync::keys::crypto_records::{
    DocumentUpdateRecordMeta, encrypt_document_loro_update_with_iv,
};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach_hydrate::HydrateAttachmentsStep;
use crate::sync::steps::attach::step_attach_hydrate_download::HydrateDownloadLimits;
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::{ConcreteStepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::trust::held_people_fixtures::{FOLDER, Person, shared_by, two_danas};

const NOW_MS: i64 = 1_775_044_800_000;
const UPDATE_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";

pub(super) fn make_signed_update(
    doc_proj: &Value,
    signer: &UserActor,
    writer_device_id: &str,
    peer_id: u64,
    text: &str,
) -> (DocumentSyncUpdateWire, Value) {
    let doc = create_document_with_peer_id(peer_id).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    let raw_update = export_updates_since(&doc, None).unwrap();
    let empty_vv = encode_base64(
        &create_document_with_peer_id(peer_id)
            .unwrap()
            .oplog_vv()
            .encode(),
    );
    let end_vv = encode_base64(&doc.oplog_vv().encode());
    let meta = DocumentUpdateRecordMeta {
        organization_id: ORG,
        document_id: DOC,
        content_key_epoch: 1,
        update_id: UPDATE_ID,
        partial_start_vv: &empty_vv,
        partial_end_vv: &end_vv,
        dependency_vv: &empty_vv,
    };
    let enc = encrypt_document_loro_update_with_iv(
        &PureRustBulkCrypto,
        &FIRST_KEY,
        &meta,
        &raw_update,
        &[0x19; 12],
    )
    .unwrap();
    let deps = [
        doc_proj["authorizingContainerPaths"][0]["path"][0]["manifestHash"]
            .as_str()
            .unwrap()
            .to_owned(),
    ];
    let sign_in = WriteHeaderSignInput {
        access_manifest_hash: doc_proj["documentManifest"]["manifestHash"]
            .as_str()
            .unwrap(),
        ciphertext_hash: &enc.ciphertext_hash,
        content_key_epoch: 1,
        content_record_id: UPDATE_ID,
        dependency_manifest_hashes: &deps,
        metadata_hash: &enc.metadata_hash,
        nonce_domain_hash: &enc.nonce_domain_hash,
        object_id: DOC,
        object_kind: "document",
        organization_id: ORG,
        signed_at: SIGNED_AT,
        target_hash: doc_proj["contentKeyBundle"]["targetHash"].as_str().unwrap(),
        writer_device_id,
        writer_public_key: &signer.author.signer_public_key,
        writer_user_id: &signer.author.signer_user_id,
    };
    let signed = sign_write_header(
        &mut TestRng(0x55),
        &sign_in,
        &signer.author.signer_secret_key,
    )
    .unwrap();
    let fp = signer.author.signer_key_fingerprint();
    let wire = DocumentSyncUpdateWire {
        id: UPDATE_ID.to_owned(),
        document_id: DOC.to_owned(),
        access_epoch: 1,
        author_fingerprint: fp.clone(),
        created_at: SIGNED_AT.to_owned(),
        dependency_version_vector: empty_vv.clone(),
        partial_start_version_vector: empty_vv.clone(),
        partial_end_version_vector: end_vv.clone(),
        plaintext_hash: enc.plaintext_hash.clone(),
        encrypted_data: enc.encrypted_data.clone(),
        write_header: signed.header_json.clone(),
        authorization_targets: None,
    };
    let json_update = json!({
        "id": UPDATE_ID,
        "documentId": DOC,
        "accessEpoch": 1,
        "authorFingerprint": fp,
        "createdAt": SIGNED_AT,
        "dependencyVersionVector": empty_vv,
        "partialStartVersionVector": empty_vv,
        "partialEndVersionVector": end_vv,
        "plaintextHash": enc.plaintext_hash,
        "encryptedData": enc.encrypted_data,
        "writeHeader": signed.header_json,
    });
    (wire, json_update)
}

pub(super) fn make_doc_fixture(share_with: Option<&Person>) -> (UserActor, Value) {
    let mut rng = TestRng(0x31);
    let alice = UserActor::new(&mut rng, ORG, "alice", "root");
    let folder = match share_with {
        Some(person) => shared_by(&alice, FOLDER, &person.actor),
        None => make_root_plan(&mut rng, ORG, FOLDER, &alice).writer_projection,
    };
    let doc_proj = document_made_in(&alice, &[&folder], &[&folder]);
    (alice, doc_proj)
}

pub(super) fn lane_for_alice(alice: &UserActor) -> DefaultSyncLaneExecutor {
    let mut exec = lane_of(alice);
    for (id, pk) in signer_keys_for(&[alice]) {
        exec.register_trusted_signer_key(id, pk).unwrap();
    }
    exec
}

fn assert_hash_mismatch_and_unpinned(
    db: &mut NativeSqliteConnection,
    org_id: &str,
    user_id: &str,
    err: &SyncError,
) {
    assert!(
        matches!(
            err,
            SyncError::Keying(r)
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
        ),
        "expected HashMismatch refusal, got: {err:?}"
    );
    assert!(
        get_effective_user_identity_pin(db, SEC_ENV.api_origin, Some(org_id), user_id)
            .unwrap()
            .is_none(),
        "unvouched signer must never be pinned in SQLite"
    );
}

fn drive_pull(
    step: &mut DrainPullPagesStep,
    deps: &mut StepRuntimeDeps<
        '_,
        ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
    >,
    dana: &Person,
    update_json: &Value,
) -> Result<Value, SyncError> {
    let mut warmed = StringSet::new();
    let mut incoming: Option<Result<HttpResponse, _>> = None;
    for _ in 0..16 {
        match step.step(deps, incoming.take(), &mut warmed)? {
            SyncStepProgress::Done(val) => return Ok(val),
            SyncStepProgress::NeedHttp(req) => {
                let resp = dana.introduce(&req).unwrap_or_else(|| {
                    assert!(req.url.ends_with("/sync"), "unexpected url: {}", req.url);
                    sec_json_resp(
                        200,
                        &json!({
                            "documentId": DOC,
                            "acceptedOutgoingUpdateIds": [],
                            "commitLsn": "0/10",
                            "commitLsnMode": "tracked",
                            "contentKeyBundles": [],
                            "pullPage": {
                                "hasMore": false,
                                "nextCursor": null,
                                "throughUpdateCount": 1,
                                "throughUpdateId": UPDATE_ID,
                            },
                            "updates": [update_json],
                        }),
                    )
                });
                incoming = Some(Ok(resp));
            }
        }
    }
    panic!("DrainPullPagesStep did not finish within 16 steps");
}

fn run_pull_with_dana(
    dana: &Person,
    share_with_dana: bool,
    verify_only: bool,
    seed: u8,
) -> (NativeSqliteConnection, Result<Value, SyncError>) {
    let (alice, doc_proj) = make_doc_fixture(share_with_dana.then_some(dana));
    let (_, update_json) = make_signed_update(
        &doc_proj,
        &dana.actor,
        &dana.actor.author.signer_device_id,
        200 + u64::from(seed),
        "dana edit",
    );
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, NOW_MS).unwrap();
    seed_document_stub(&mut db, "note", "loc-1", DOC);
    let mut exec = lane_for_alice(&alice);
    let mut rng = TestRng(seed);
    let mut held = HeldProjectionCitations::default();
    let mut step = if verify_only {
        DrainPullPagesStep::verify_raw(
            "note".to_owned(),
            "loc-1".to_owned(),
            DOC.to_owned(),
            doc_proj,
        )
    } else {
        DrainPullPagesStep::pull_all(
            "note".to_owned(),
            "loc-1".to_owned(),
            DOC.to_owned(),
            doc_proj,
        )
    };
    let res = {
        let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);
        drive_pull(&mut step, &mut deps, dana, &update_json)
    };
    (db, res)
}

#[test]
fn document_pull_refuses_unvouched_update_signer_without_pinning() {
    let [dana, _] = two_danas(ORG);
    let (mut db, res) = run_pull_with_dana(&dana, false, false, 0x41);
    assert_hash_mismatch_and_unpinned(&mut db, ORG, dana.id(), &res.unwrap_err());
}

#[test]
fn document_pull_pins_vouched_collaborator_after_verification() {
    let [dana, _] = two_danas(ORG);
    let (mut db, res) = run_pull_with_dana(&dana, true, false, 0x45);
    let _ = res.unwrap();
    assert!(
        get_effective_user_identity_pin(&mut db, SEC_ENV.api_origin, Some(ORG), dana.id())
            .unwrap()
            .is_some(),
        "vouched collaborator verified during document pull must be pinned"
    );
}

#[test]
fn verify_document_history_keeps_vouched_pulled_signer_unpinned_and_refuses_stranger() {
    let [dana, _] = two_danas(ORG);
    let (mut vouched_db, vouched_res) = run_pull_with_dana(&dana, true, true, 0x42);
    let _ = vouched_res.unwrap();
    assert!(
        get_effective_user_identity_pin(&mut vouched_db, SEC_ENV.api_origin, Some(ORG), dana.id())
            .unwrap()
            .is_none(),
        "read-only verify_raw must never write identity pins to SQLite"
    );

    let (mut unshared_db, unshared_res) = run_pull_with_dana(&dana, false, true, 0x43);
    assert_hash_mismatch_and_unpinned(&mut unshared_db, ORG, dana.id(), &unshared_res.unwrap_err());
}

#[test]
fn attachment_hydration_refuses_unvouched_binding_signer_without_pinning() {
    let [dana, _] = two_danas("org-1");
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, NOW_MS).unwrap();
    let mut rng = TestRng(0x44);
    let fx = AttachmentTestFixture::new(&mut rng);
    let mut exec = fixture_exec(&fx);
    let mut held = HeldProjectionCitations::default();
    let mut blobs = MemoryBlobStore::new();

    let plaintext = b"attachment-payload";
    seed_loro_doc(
        &mut db,
        "loc-hyd",
        "doc-hyd",
        &[DocumentAttachment {
            slot_id: "slot-1".to_owned(),
            name: "a.txt".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: u64::try_from(plaintext.len()).unwrap(),
            content_sha256: hex_lower(&sha256_bytes(plaintext)),
        }],
    );
    let (doc_mh, ctr_mh) = ("a".repeat(64), "b".repeat(64));
    let blob_id = "66666666-6666-4666-8666-666666666601";
    let (ck, ns) = ([0x61_u8; 32], [0x42_u8; 12]);
    let plan = prepare_blob_encryption(
        &PureRustBulkCrypto,
        "org-1",
        blob_id,
        1,
        &ck,
        &ns,
        &SliceBlobSource(plaintext),
    )
    .unwrap();
    let mut bogus = build_signed_attachment_summary_json(
        &fx,
        &mut rng,
        AttachmentBindingIds::new(blob_id, "bind-1", "doc-hyd", "slot-1"),
        (&doc_mh, &ctr_mh),
        (&ck, &plan),
    )["attachments"][0]
        .clone();
    bogus["writeHeader"]["writerUserId"] = json!(dana.id());

    let doc_proj = hydrate_doc_projection(&mut exec, &fx, "doc-hyd", &doc_mh, &ctr_mh);
    let mut step = HydrateAttachmentsStep::new(
        "loc-hyd".to_owned(),
        "doc-hyd".to_owned(),
        doc_proj,
        HydrateDownloadLimits::default(),
    );
    let mut warmed = StringSet::new();
    let mut incoming = None;
    let mut saw_download = false;
    let err = {
        let mut deps = sec_deps(&mut exec, &mut db, Some(&mut blobs), &mut rng, &mut held);
        loop {
            match step.step(&mut deps, incoming.take(), &mut warmed) {
                Ok(SyncStepProgress::Done(())) => panic!("unvouched binding must not hydrate"),
                Ok(SyncStepProgress::NeedHttp(req)) => {
                    saw_download |= req.url.ends_with("/download");
                    let resp = dana
                        .introduce(&req)
                        .unwrap_or_else(|| sec_json_resp(200, &json!({ "attachments": [bogus] })));
                    incoming = Some(Ok(resp));
                }
                Err(err) => break err,
            }
        }
    };
    assert!(!saw_download, "must refuse before requesting blob download");
    assert_hash_mismatch_and_unpinned(&mut db, "org-1", dana.id(), &err);
}
