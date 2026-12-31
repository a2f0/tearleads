//! Direct negative security tests for attachment bind, download verification,
//! and resumable hydration (`step_attach_bind`, `step_attach_hydrate_download`,
//! `step_attach_hydrate`).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
};
use crate::crdt::{create_document_with_peer_id, encode_base64, export_updates_since};
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, TestRng, build_signed_attachment_summary_json,
    make_bind_ack_from_request, raw_resp, seed_document_stub, staged_pending_attachment,
};

use crate::sync::attachments::{
    BindEnvelopeInput, build_signed_bind_envelope, prepare_blob_encryption, rejected_binding_key,
};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::hex_lower;
use crate::sync::ids::DocumentId;
use crate::sync::keys::crypto_blobs::md5_base64;
use crate::sync::keys::crypto_kek::compute_container_kek_material_id;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach_bind::{
    settle_adopt_bindings_response, settle_bind_post_response, verify_grant_and_build_put,
    verify_part_put_etag,
};
use crate::sync::steps::attach::step_attach_hydrate::HydrateAttachmentsStep;
use crate::sync::steps::attach::step_attach_hydrate_download::{
    HydrateDownloadLimits, MAX_HYDRATE_BLOB_BYTES,
};
use crate::sync::steps::repair::step_left_out_folder_attach_tests::upload_in_progress;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

#[path = "sync_signer_regression_tests.rs"]
mod signer_regression_tests;
#[path = "sync_vouching_regression_tests.rs"]
mod vouching_regression_tests;

pub(in crate::sync) const SEC_ENV: StepHttpEnv<'static> = StepHttpEnv {
    api_origin: "https://api.example",
    bearer_token: Some("tok-sec"),
    now_ms: 1_775_044_800_000,
    now_iso: "2026-04-07T00:00:05.000Z",
};

pub(in crate::sync) type TestDeps<'a> =
    StepRuntimeDeps<'a, ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>>;

pub(in crate::sync) fn sec_deps<'a>(
    exec: &'a mut DefaultSyncLaneExecutor,
    storage: &'a mut NativeSqliteConnection,
    blob_store: Option<&'a mut dyn BlobStorePort>,
    rng: &'a mut TestRng,
    held_citations: &'a mut HeldProjectionCitations,
) -> TestDeps<'a> {
    StepRuntimeDeps {
        exec,
        storage,
        blob_store,
        crypto: &PureRustBulkCrypto,
        rng,
        held_citations,
        editing_sessions: None,
        env: SEC_ENV,
    }
}

pub(in crate::sync) fn sec_json_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

pub(in crate::sync) fn fixture_exec(fx: &AttachmentTestFixture) -> DefaultSyncLaneExecutor {
    let author = ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-test".to_owned(),
        signer_device_id: "dev-test".to_owned(),
        signer_public_key: fx.dsa_pk.clone(),
        signer_secret_key: Zeroizing::new(fx.dsa_sk.clone()),
    };
    let mut exec = DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "note", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new("user-test", "dev-test", &fx.dsa_fp),
        fx.dsa_pk.clone(),
    )
    .unwrap();
    let _ = exec
        .known_container_keks_mut()
        .insert("cke-1".to_owned(), Zeroizing::new(fx.container_kek));
    exec
}

pub(in crate::sync) fn seed_loro_doc(
    db: &mut NativeSqliteConnection,
    local_id: &str,
    doc_id: &str,
    attachments: &[DocumentAttachment],
) {
    seed_settled_doc(db, "note", local_id, doc_id, attachments);
}

/// A note with `attachments` that the server has seen.
pub(in crate::sync) fn seed_settled_doc(
    db: &mut NativeSqliteConnection,
    app_kind: &str,
    local_id: &str,
    doc_id: &str,
    attachments: &[DocumentAttachment],
) {
    seed_document_stub(db, app_kind, local_id, doc_id);
    let doc = create_document_with_peer_id(77).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    add_document_attachments(&doc, attachments).unwrap();
    let bytes = export_updates_since(&doc, None).unwrap();
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: format!("settled:{local_id}:1"),
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&bytes),
            created_at: "2026-04-07T00:00:00.000Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

#[test]
fn step_attach_bind_rejects_grant_etag_ack_and_forged_adoption() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let mut rng = TestRng(0x21);
    let fx = AttachmentTestFixture::new(&mut rng);
    let other_fx = AttachmentTestFixture::new(&mut rng);
    let mut exec = fixture_exec(&fx);
    let mut held = HeldProjectionCitations::default();
    let mut blobs = MemoryBlobStore::new();

    let payload = b"secret-attachment-body";
    let blob_id = "11111111-1111-4111-8111-111111111111";
    let bind_id = "22222222-2222-4222-8222-222222222222";
    let pending = staged_pending_attachment("loc-1", "slot-1", "key-1", payload, blob_id, "stg-1");
    upsert_pending_attachment(&mut db, &pending).unwrap();
    let content_key = [0x77_u8; 32];
    let nonce_seed = [0x33_u8; 12];
    let plan = prepare_blob_encryption(
        &PureRustBulkCrypto,
        "org-1",
        blob_id,
        1,
        &content_key,
        &nonce_seed,
        &SliceBlobSource(payload),
    )
    .unwrap();
    let part = plan
        .encrypt_transport_part(&PureRustBulkCrypto, &SliceBlobSource(payload), 0)
        .unwrap();
    let part_md5 = md5_base64(&part);
    let (doc_mh, ctr_mh) = ("a".repeat(64), "b".repeat(64));
    let access = fx.access(&doc_mh, &ctr_mh);
    let signer = fx.signer();
    let prepared = build_signed_bind_envelope(
        &mut rng,
        &BindEnvelopeInput {
            signer: &signer,
            access: &access,
            plan: &plan,
            content_key: &content_key,
            binding_id: bind_id,
            event_id: "33333333-3333-4333-8333-333333333333",
            document_id: DocumentId::new("doc-1"),
            slot_id: "slot-1",
            expected_binding_id: None,
            stage_id: "stg-1",
            signed_at: SEC_ENV.now_iso,
        },
    )
    .unwrap();
    let mut bad_ack =
        make_bind_ack_from_request(&Value::Object(prepared.base_body.clone()), blob_id);
    bad_ack["eventHash"] = Value::String("f".repeat(64));
    let mut active = upload_in_progress(pending, payload, plan, access);
    active.binding_id = Some(bind_id.to_owned());
    let forged_summary = build_signed_attachment_summary_json(
        &other_fx,
        &mut rng,
        AttachmentBindingIds::new(blob_id, bind_id, "doc-1", "slot-1"),
        (&doc_mh, &ctr_mh),
        (&content_key, &active.plan),
    );

    let mut deps = sec_deps(&mut exec, &mut db, Some(&mut blobs), &mut rng, &mut held);

    // 1. Part-grant stage/upload mismatch & metadata mismatch.
    let src = json!({ "kind": "signed-url", "url": "https://r2.example/p1", "expiresAt": "2026-04-08T00:00:00.000Z" });
    for (sid, md5_val, needle) in [
        ("stg-wrong", part_md5.as_str(), "stage/upload mismatch"),
        ("stg-1", "AAAAAAAAAAAAAAAAAAAAAA==", "metadata mismatch"),
    ] {
        let resp = sec_json_resp(
            200,
            &json!({ "stageId": sid, "uploadId": "upl-1", "partNumber": 1, "byteLength": part.len(), "contentMd5": md5_val, "source": src }),
        );
        let msg = verify_grant_and_build_put(&deps, &active, Ok(resp), 1, part.clone(), &part_md5)
            .unwrap_err()
            .to_string();
        assert!(msg.contains(needle), "expected '{needle}', got '{msg}'");
    }

    // 2. Part PUT missing ETag.
    let etag_err = verify_part_put_etag(Ok(raw_resp(200, Vec::new()))).unwrap_err();
    assert!(etag_err.to_string().contains("missing ETag"));

    // 3. Mismatched bind ack & forged non-self-authored adoption fail without persisting.
    let bind_resp = Ok(sec_json_resp(200, &bad_ack));
    let bind_err = settle_bind_post_response(&mut deps, &mut active, &prepared, bind_resp)
        .err()
        .expect("bad bind ack must fail");
    assert!(bind_err.to_string().contains("bind ack did not match"));
    let adopt_resp = Ok(sec_json_resp(200, &forged_summary));
    let adopt_err =
        settle_adopt_bindings_response(&mut deps, "doc-1", &mut active, adopt_resp).unwrap_err();
    assert!(
        adopt_err
            .to_string()
            .contains("adopted attachment binding writeHeader did not match staged blob plan"),
        "unexpected adopt error: {adopt_err}"
    );
    assert_eq!(
        list_attachment_blob_projections(deps.storage, "loc-1")
            .unwrap()
            .len(),
        0
    );
}

pub(in crate::sync) fn hydrate_doc_projection(
    exec: &mut DefaultSyncLaneExecutor,
    fx: &AttachmentTestFixture,
    doc_id: &str,
    doc_mh: &str,
    ctr_mh: &str,
) -> Value {
    let real_kek_id = compute_container_kek_material_id("ctr-1", 1, &fx.container_kek).unwrap();
    let _ = exec
        .known_container_keks_mut()
        .insert(real_kek_id.clone(), Zeroizing::new(fx.container_kek));
    json!({
        "documentId": doc_id, "organizationId": "org-1",
        "documentManifest": {
            "manifestHash": doc_mh,
            "state": { "documentId": doc_id, "organizationId": "org-1", "linkedContainerIds": ["ctr-1"] },
        },
        "documentKekTargets": {
            "documentId": doc_id, "linkSetManifestHash": doc_mh,
            "documentKeyTargetHash": "c".repeat(64), "targets": [],
        },
        "authorizingContainerPaths": [{
            "containerId": "ctr-1", "organizationId": "org-1",
            "path": [{
                "manifestHash": ctr_mh,
                "state": {
                    "containerId": "ctr-1", "organizationId": "org-1",
                    "containerKeyEpochId": real_kek_id,
                    "containerKeyPublicKey": encode_canonical_base64(&fx.kem_pk),
                    "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
                    "directGrants": [{ "subjectType": "user", "subjectId": "user-test", "accessLevel": "write" }],
                    "referencedPrincipalHeads": [],
                },
            }],
            "containerKeks": [{
                "containerId": "ctr-1", "containerKeyEpoch": 1, "containerKeyEpochId": real_kek_id,
                "keyring": Value::Null, "wraps": [],
            }],
        }],
    })
}

#[test]
fn step_attach_hydrate_skips_oversized_slot_and_protects_held_intent_mismatch() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let mut rng = TestRng(0x23);
    let fx = AttachmentTestFixture::new(&mut rng);
    let mut exec = fixture_exec(&fx);
    let mut held = HeldProjectionCitations::default();
    let mut blobs = MemoryBlobStore::new();

    let (doc_mh, ctr_mh) = ("a".repeat(64), "b".repeat(64));
    let (pt_big, pt_small, pt_wrong) = (b"big-payload", b"small-valid-payload", b"wrong-payload");
    let (sha_big, sha_small, sha_held_expected) = (
        hex_lower(&sha256_bytes(pt_big)),
        hex_lower(&sha256_bytes(pt_small)),
        hex_lower(&sha256_bytes(b"original-held-bytes")),
    );
    let att =
        |slot_id: &str, name: &str, byte_length: u64, content_sha256: String| DocumentAttachment {
            slot_id: slot_id.to_owned(),
            name: name.to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length,
            content_sha256,
        };
    seed_loro_doc(
        &mut db,
        "loc-hyd",
        "doc-hyd",
        &[
            att("slot-big", "big.bin", 2048, sha_big.clone()),
            att(
                "slot-small",
                "small.txt",
                pt_small.len() as u64,
                sha_small.clone(),
            ),
            att("slot-held", "held.txt", 19, sha_held_expected.clone()),
        ],
    );
    blobs
        .write_blob("blob-old-held", b"original-held-bytes")
        .unwrap();
    upsert_attachment_blob_projection(
        &mut db,
        &AttachmentBlobProjectionRecord {
            local_id: "loc-hyd".to_owned(),
            slot_id: "slot-held".to_owned(),
            blob_id: Some("old-blob-id".to_owned()),
            storage_key: "blob-old-held".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: 19,
            content_sha256: sha_held_expected.clone(),
            updated_at: SEC_ENV.now_iso.to_owned(),
            detached_at: None,
        },
    )
    .unwrap();

    let (bid_big, bid_small, bid_held) = (
        "44444444-4444-4444-8444-444444444401",
        "44444444-4444-4444-8444-444444444402",
        "44444444-4444-4444-8444-444444444403",
    );
    let make_item = |rng: &mut TestRng, bid: &str, bind_id: &str, slot_id: &str, pt: &[u8]| {
        let (ck, ns) = ([0x61_u8; 32], [0x42_u8; 12]);
        let plan = prepare_blob_encryption(
            &PureRustBulkCrypto,
            "org-1",
            bid,
            1,
            &ck,
            &ns,
            &SliceBlobSource(pt),
        )
        .unwrap();
        let ct = plan
            .encrypt_transport_part(&PureRustBulkCrypto, &SliceBlobSource(pt), 0)
            .unwrap();
        let sum = build_signed_attachment_summary_json(
            &fx,
            rng,
            AttachmentBindingIds::new(bid, bind_id, "doc-hyd", slot_id),
            (&doc_mh, &ctr_mh),
            (&ck, &plan),
        );
        (sum["attachments"][0].clone(), plan, ct)
    };
    let (sum_big, plan_big, _) = make_item(&mut rng, bid_big, "bind-big", "slot-big", pt_big);
    let (sum_small, plan_small, ct_small) =
        make_item(&mut rng, bid_small, "bind-small", "slot-small", pt_small);
    let (sum_held, plan_held, ct_held) =
        make_item(&mut rng, bid_held, "bind-held-new", "slot-held", pt_wrong);

    let doc_proj = hydrate_doc_projection(&mut exec, &fx, "doc-hyd", &doc_mh, &ctr_mh);
    let limits = HydrateDownloadLimits {
        range_chunk_bytes: 8 * 1024 * 1024,
        max_download_bytes: Some(MAX_HYDRATE_BLOB_BYTES),
        unranged_byte_cap: Some(1024),
    };
    let mut step =
        HydrateAttachmentsStep::new("loc-hyd".to_owned(), "doc-hyd".to_owned(), doc_proj, limits);
    let mut warmed = StringSet::new();
    let mut incoming = None;
    let desc_resp = |bid: &str, len: u64, sha: &str| {
        sec_json_resp(
            200,
            &json!({ "blobId": bid, "byteLength": len, "sha256": sha, "source": { "kind": "api" } }),
        )
    };
    let routes: Vec<(String, HttpResponse)> = vec![
        (
            "/documents/doc-hyd/attachments".to_owned(),
            sec_json_resp(
                200,
                &json!({ "attachments": [sum_big, sum_small, sum_held] }),
            ),
        ),
        (
            format!("/blobs/{bid_big}/download"),
            desc_resp(bid_big, 2048, &plan_big.encrypted_sha256),
        ),
        (
            format!("/blobs/{bid_small}/download"),
            desc_resp(
                bid_small,
                plan_small.encrypted_byte_length,
                &plan_small.encrypted_sha256,
            ),
        ),
        (format!("/blobs/{bid_small}/bytes"), raw_resp(200, ct_small)),
        (
            format!("/blobs/{bid_held}/download"),
            desc_resp(
                bid_held,
                plan_held.encrypted_byte_length,
                &plan_held.encrypted_sha256,
            ),
        ),
        (format!("/blobs/{bid_held}/bytes"), raw_resp(200, ct_held)),
    ];
    let mut deps = sec_deps(&mut exec, &mut db, Some(&mut blobs), &mut rng, &mut held);
    for _ in 0..20 {
        match step.step(&mut deps, incoming.take(), &mut warmed).unwrap() {
            SyncStepProgress::Done(()) => break,
            SyncStepProgress::NeedHttp(req) => {
                let (_, resp) = routes
                    .iter()
                    .find(|(suffix, _)| req.url.ends_with(suffix.as_str()))
                    .unwrap_or_else(|| panic!("unexpected hydrate request: {}", req.url));
                incoming = Some(Ok(resp.clone()));
            }
        }
    }

    assert_eq!(
        blobs
            .read_blob(&format!("blob-{bid_small}"))
            .unwrap()
            .as_deref(),
        Some(pt_small.as_slice())
    );
    assert_eq!(
        blobs.read_blob("blob-old-held").unwrap().as_deref(),
        Some(b"original-held-bytes".as_slice())
    );
    let projs = list_attachment_blob_projections(&mut db, "loc-hyd").unwrap();
    let held_proj = projs.iter().find(|p| p.slot_id == "slot-held").unwrap();
    assert_eq!(held_proj.storage_key, "blob-old-held");
    assert!(projs.iter().any(|p| p.slot_id == "slot-small"));
    assert!(!projs.iter().any(|p| p.slot_id == "slot-big"));
    let rej = exec.rejected_served_bindings_mut();
    assert!(rej.contains(&rejected_binding_key("slot-big", "bind-big", &sha_big)));
    assert!(rej.contains(&rejected_binding_key(
        "slot-held",
        "bind-held-new",
        &sha_held_expected
    )));
}
