//! Unit and security tests for [`super::step_attach_recover::RecoverDetachedAttachmentsStepMachine`]:
//! local-blob recovery, grace-period pagination, metadataHash pre-filtering,
//! tampered write-header incident reporting & sibling fallback, oversized-blob
//! rejection, substituted-plaintext rejection, repeat-cursor guard, and purge refusal.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections, list_pending_attachments,
    upsert_attachment_blob_projection,
};
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::admin_roster_vouching_fixtures::ORIGIN;
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::test_support::{
    AttachmentTestFixture, TestRng, build_signed_attachment_summary_json, raw_resp,
    seed_document_stub,
};

use super::attachments::prepare_blob_encryption;
use super::crypto_kek::compute_container_kek_material_id;
use super::document_sync_types::WriterKeyIdentity;
use super::executor::DefaultSyncLaneExecutor;
use super::held_people_fixtures::Person;
use super::hex_lower;
use super::mutations::author::ContainerMutationAuthor;
use super::mutations::wraps::CallerUnwrapKeys;
use super::projections_citations::HeldProjectionCitations;
use super::step_attach_recover::{
    RecoverDetachedAttachmentsResult, RecoverDetachedAttachmentsStepMachine, RecoverDetachedSource,
    RecoverDetachedTargetSlot, RecoveredDetachedAttachment,
};
use super::step_http::SyncStepProgress;
use super::step_machine_attach_security_tests::{SEC_ENV, sec_deps, sec_json_resp};

#[path = "step_attach_recover_replaced_tests.rs"]
mod replaced_tests;
#[path = "step_attach_recover_signer_tests.rs"]
mod signer_tests;
#[path = "step_attach_recover_unused_tests.rs"]
mod unused_tests;

const NOW_MS: i64 = 1_775_044_800_000;

struct RecoveryHarness {
    db: NativeSqliteConnection,
    rng: TestRng,
    fx: AttachmentTestFixture,
    doc_mh: String,
    ctr_mh: String,
    exec: DefaultSyncLaneExecutor,
    held: HeldProjectionCitations,
    blobs: MemoryBlobStore,
    /// Whom the server can introduce.
    person: Option<Person>,
}

impl RecoveryHarness {
    fn new(seed: u8) -> Self {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, NOW_MS).unwrap();
        seed_document_stub(&mut db, "note", "local-1", "doc-1");
        let mut rng = TestRng(seed);
        let fx = AttachmentTestFixture::new(&mut rng);
        let (doc_mh, ctr_mh) = ("a".repeat(64), "b".repeat(64));
        let author = ContainerMutationAuthor {
            organization_id: "org-1".to_owned(),
            signer_user_id: "user-test".to_owned(),
            signer_device_id: "dev-test".to_owned(),
            signer_public_key: fx.dsa_pk.clone(),
            signer_secret_key: Zeroizing::new(fx.dsa_sk.clone()),
        };
        let mut exec =
            DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "note", 77);
        exec.register_trusted_signer_key(
            WriterKeyIdentity::new("user-test", "dev-test", &fx.dsa_fp),
            fx.dsa_pk.clone(),
        )
        .unwrap();
        let real_kek_id = compute_container_kek_material_id("ctr-1", 1, &fx.container_kek).unwrap();
        let _ = exec
            .known_container_keks_mut()
            .insert("cke-1".to_owned(), Zeroizing::new(fx.container_kek));
        let _ = exec
            .known_container_keks_mut()
            .insert(real_kek_id.clone(), Zeroizing::new(fx.container_kek));
        let doc_proj = json!({
            "documentId": "doc-1", "organizationId": "org-1",
            "documentManifest": {
                "manifestHash": doc_mh,
                "state": { "documentId": "doc-1", "organizationId": "org-1", "linkedContainerIds": ["ctr-1"] },
            },
            "documentKekTargets": {
                "documentId": "doc-1", "linkSetManifestHash": doc_mh,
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
                    "containerId": "ctr-1", "containerKeyEpoch": 1,
                    "containerKeyEpochId": real_kek_id, "keyring": Value::Null, "wraps": [],
                }],
            }],
        });
        exec.insert_verified_doc_projection("doc-1".to_owned(), doc_proj);
        Self {
            db,
            rng,
            fx,
            doc_mh,
            ctr_mh,
            exec,
            held: HeldProjectionCitations::default(),
            blobs: MemoryBlobStore::new(),
            person: None,
        }
    }

    fn make_candidate(
        &mut self,
        blob_id: &str,
        binding_id: &str,
        slot_id: &str,
        plaintext: &[u8],
        detached_at: &str,
    ) -> (Value, Vec<u8>, String) {
        let (ck, ns) = ([0x42_u8; 32], [0x11_u8; 12]);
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
        let encrypted = plan
            .encrypt_transport_part(&PureRustBulkCrypto, &SliceBlobSource(plaintext), 0)
            .unwrap();
        let mut summary = build_signed_attachment_summary_json(
            &self.fx,
            &mut self.rng,
            blob_id,
            binding_id,
            "doc-1",
            slot_id,
            &self.doc_mh,
            &self.ctr_mh,
            &ck,
            &plan,
        )[0]
        .clone();
        summary.as_object_mut().unwrap().insert(
            "detachedAt".to_owned(),
            Value::String(detached_at.to_owned()),
        );
        (summary, encrypted, plan.encrypted_sha256)
    }

    fn drive(
        &mut self,
        machine: &mut RecoverDetachedAttachmentsStepMachine,
        mut respond: impl FnMut(&HttpRequest) -> HttpResponse,
    ) -> Result<RecoverDetachedAttachmentsResult, super::SyncError> {
        let mut incoming = None;
        for _ in 0..64 {
            let mut deps = sec_deps(
                &mut self.exec,
                &mut self.db,
                Some(&mut self.blobs),
                &mut self.rng,
                &mut self.held,
            );
            deps.env.api_origin = ORIGIN;
            match machine.step(&mut deps, incoming.take())? {
                SyncStepProgress::NeedHttp(req) => {
                    let known = self.person.as_ref().and_then(|it| it.introduce(&req));
                    incoming = Some(Ok(known.unwrap_or_else(|| respond(&req))));
                }
                SyncStepProgress::Done(res) => return Ok(res),
            }
        }
        panic!("RecoverDetachedAttachmentsStepMachine did not finish within 64 HTTP steps");
    }
}

#[test]
fn recovers_verified_local_blob_without_network_and_enqueues_fresh_reupload() {
    let mut h = RecoveryHarness::new(0x10);
    let plaintext = b"locally held detached file bytes";
    let sha = hex_lower(&sha256_bytes(plaintext));
    h.blobs.write_blob("blob-old-server-id", plaintext).unwrap();
    let recovered_key = format!("blob-local-{sha}");
    h.blobs.write_blob(&recovered_key, b"damaged").unwrap();
    upsert_attachment_blob_projection(
        &mut h.db,
        &AttachmentBlobProjectionRecord {
            local_id: "local-1".to_owned(),
            slot_id: "slot-1".to_owned(),
            blob_id: Some("old-server-id".to_owned()),
            storage_key: "blob-old-server-id".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: i64::try_from(plaintext.len()).unwrap(),
            content_sha256: sha.clone(),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
            detached_at: Some("2026-04-07T00:00:01.000Z".to_owned()),
        },
    )
    .unwrap();

    let mut machine = RecoverDetachedAttachmentsStepMachine::new(
        "local-1",
        "doc-1",
        vec![RecoverDetachedTargetSlot {
            slot_id: "slot-1".to_owned(),
            name: "notes.txt".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: u64::try_from(plaintext.len()).unwrap(),
            content_sha256: sha.clone(),
        }],
    );

    let res = h
        .drive(&mut machine, |req| {
            panic!("unexpected HTTP request for local blob hit: {}", req.url)
        })
        .unwrap();

    assert_eq!(res.recovered.len(), 1);
    assert_eq!(res.unrecovered_slot_ids, Vec::<String>::new());
    assert_eq!(res.recovered[0].source, RecoverDetachedSource::Local);
    assert_eq!(res.recovered[0].storage_key, format!("blob-local-{sha}"));
    assert_eq!(res.recovered[0].source_blob_id, None);
    assert_eq!(
        h.blobs
            .read_blob(&format!("blob-local-{sha}"))
            .unwrap()
            .as_deref(),
        Some(plaintext.as_slice())
    );

    let projs = list_attachment_blob_projections(&mut h.db, "local-1").unwrap();
    assert_eq!(projs.len(), 1);
    assert_eq!(projs[0].blob_id, None);
    assert_eq!(projs[0].detached_at, None);

    let pending = list_pending_attachments(&mut h.db, "local-1").unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].slot_id, "slot-1");
    assert_eq!(pending[0].name, "notes.txt");
    assert_eq!(pending[0].upload, None);
}

#[test]
fn paginates_filters_skips_tampered_oversized_and_substituted_and_recovers_valid_sibling() {
    let mut h = RecoveryHarness::new(0x22);
    let target_plain = b"authentic detached target!!";
    let target_sha = hex_lower(&sha256_bytes(target_plain));
    let wrong_content_same_len = b"SUBSTITUTED same-len bytes!";
    assert_eq!(target_plain.len(), wrong_content_same_len.len());

    let (bid_junk, bid_tamp, bid_over, bid_sub, bid_ok) = (
        "55555555-5555-4555-8555-555555555501",
        "55555555-5555-4555-8555-555555555502",
        "55555555-5555-4555-8555-555555555503",
        "55555555-5555-4555-8555-555555555504",
        "55555555-5555-4555-8555-555555555505",
    );
    let (junk_sum, _, _) = h.make_candidate(
        bid_junk,
        "bind-1",
        "slot-1",
        b"short",
        "2026-04-07T00:00:05.000000Z",
    );
    let (mut tamp_sum, _, _) = h.make_candidate(
        bid_tamp,
        "bind-2",
        "slot-1",
        target_plain,
        "2026-04-07T00:00:04.000000Z",
    );
    tamp_sum["writeHeader"]["signature"] = json!("AAAA");
    let (over_sum, _, over_sha) = h.make_candidate(
        bid_over,
        "bind-3",
        "slot-1",
        target_plain,
        "2026-04-07T00:00:03.000000Z",
    );
    let (sub_sum, sub_ct, sub_sha) = h.make_candidate(
        bid_sub,
        "bind-4",
        "slot-1",
        wrong_content_same_len,
        "2026-04-07T00:00:02.000000Z",
    );
    let (ok_sum, ok_ct, ok_sha) = h.make_candidate(
        bid_ok,
        "bind-5",
        "slot-1",
        target_plain,
        "2026-04-07T00:00:01.000000Z",
    );

    let (page1, page2) = (
        json!([junk_sum, tamp_sum]),
        json!([over_sum, sub_sum, ok_sum]),
    );
    let mut seen_urls = Vec::new();
    let mut machine = RecoverDetachedAttachmentsStepMachine::new(
        "local-1",
        "doc-1",
        vec![RecoverDetachedTargetSlot {
            slot_id: "slot-1".to_owned(),
            name: "recovered.bin".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: u64::try_from(target_plain.len()).unwrap(),
            content_sha256: target_sha.clone(),
        }],
    );

    let desc_resp = |bid: &str, len: u64, sha: &str| {
        sec_json_resp(
            200,
            &json!({ "blobId": bid, "byteLength": len, "sha256": sha, "source": { "kind": "api" } }),
        )
    };
    let res = h
        .drive(&mut machine, |req| {
            seen_urls.push(req.url.clone());
            if req.url.contains("/kek-log") {
                return sec_json_resp(200, &json!({ "epochs": [] }));
            }
            if req
                .url
                .contains("/attachments/recoverable?limit=100&slotId=slot-1")
                && !req.url.contains("afterBindingId=")
            {
                return sec_json_resp(200, &page1);
            }
            if req.url.contains("afterBindingId=bind-2")
                && req
                    .url
                    .contains("beforeDetachedAt=2026-04-07T00%3A00%3A04.000000Z")
            {
                return sec_json_resp(200, &page2);
            }
            if req
                .url
                .ends_with(&format!("/recoverable/{bid_over}/download"))
            {
                return desc_resp(bid_over, 999_999_999, &over_sha);
            }
            if req
                .url
                .ends_with(&format!("/recoverable/{bid_sub}/download"))
            {
                return desc_resp(bid_sub, u64::try_from(sub_ct.len()).unwrap(), &sub_sha);
            }
            if req.url.ends_with(&format!("/recoverable/{bid_sub}/bytes")) {
                return raw_resp(200, sub_ct.clone());
            }
            if req
                .url
                .ends_with(&format!("/recoverable/{bid_ok}/download"))
            {
                return desc_resp(bid_ok, u64::try_from(ok_ct.len()).unwrap(), &ok_sha);
            }
            if req.url.ends_with(&format!("/recoverable/{bid_ok}/bytes")) {
                return raw_resp(200, ok_ct.clone());
            }
            panic!("unexpected HTTP request: {}", req.url);
        })
        .unwrap();

    assert!(!seen_urls.iter().any(|u| u.contains(bid_junk)));
    assert!(!seen_urls.iter().any(|u| u.contains(bid_tamp)));
    assert!(
        !seen_urls
            .iter()
            .any(|u| u.contains(&format!("{bid_over}/bytes")))
    );

    let incidents = list_security_incidents(&mut h.db, 20).unwrap();
    assert!(incidents.iter().any(|inc| {
        inc.operation == "recover_detached_attachment"
            && inc.object_kind == "blob"
            && inc.object_id.as_deref() == Some(bid_tamp)
    }));

    assert_eq!(res.recovered.len(), 1);
    assert_eq!(res.unrecovered_slot_ids, Vec::<String>::new());
    assert_eq!(res.recovered[0].source, RecoverDetachedSource::Remote);
    assert_eq!(res.recovered[0].source_blob_id.as_deref(), Some(bid_ok));
    assert_eq!(
        h.blobs
            .read_blob(&format!("blob-local-{target_sha}"))
            .unwrap()
            .as_deref(),
        Some(target_plain.as_slice())
    );
    let pending = list_pending_attachments(&mut h.db, "local-1").unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].content_sha256, target_sha);
}

#[test]
fn stops_on_non_advancing_cursor_and_refuses_terminally_purged_document() {
    let mut h = RecoveryHarness::new(0x33);
    let (stuck_sum, _, _) = h.make_candidate(
        "55555555-5555-4555-8555-555555555599",
        "bind-stuck",
        "slot-1",
        b"wrong-length",
        "2026-04-07T00:00:01.000000Z",
    );
    let stuck_page = json!([stuck_sum]);
    let mut list_calls = 0_u32;
    let target = RecoverDetachedTargetSlot {
        slot_id: "slot-1".to_owned(),
        name: "missing.txt".to_owned(),
        mime_type: None,
        byte_length: 99,
        content_sha256: "a".repeat(64),
    };
    let mut machine =
        RecoverDetachedAttachmentsStepMachine::new("local-1", "doc-1", vec![target.clone()]);

    let res = h
        .drive(&mut machine, |req| {
            if req.url.contains("/kek-log") {
                return sec_json_resp(200, &json!({ "epochs": [] }));
            }
            if req.url.contains("/attachments/recoverable?") {
                list_calls += 1;
                return sec_json_resp(200, &stuck_page);
            }
            panic!("unexpected request: {}", req.url);
        })
        .unwrap();
    assert_eq!(list_calls, 2);
    assert_eq!(res.recovered, Vec::<RecoveredDetachedAttachment>::new());
    assert_eq!(res.unrecovered_slot_ids, vec!["slot-1".to_owned()]);

    let _ = record_document_purge_checkpoint(
        &mut h.db,
        &DocumentPurgeCheckpoint {
            document_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            document_manifest_hash: h.doc_mh.clone(),
            purge_event_hash: "c".repeat(64),
            updated_at: SEC_ENV.now_iso.to_owned(),
        },
    )
    .unwrap();
    let mut purged_machine =
        RecoverDetachedAttachmentsStepMachine::new("local-1", "doc-1", vec![target]);
    let err = h
        .drive(&mut purged_machine, |req| {
            panic!("purged document must not issue HTTP: {}", req.url)
        })
        .unwrap_err();
    assert!(err.to_string().contains("terminally purged"));
}
