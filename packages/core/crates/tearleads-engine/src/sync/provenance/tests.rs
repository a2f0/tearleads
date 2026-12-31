//! Security and lifecycle tests for verified provenance persistence in
//! `container_verified_attribution` and `blob_verified_attribution` (`#4643` Phase 4b).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::upsert_pending_attachment;
use tearleads_client::repos::blob_attribution::{
    BlobAttributionEventType, BlobVerifiedAttributionRecord, VerifiedBlobUploader,
    list_blob_verified_attribution_for_document, record_blob_verified_attribution,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
    list_container_verified_attribution, record_container_verified_attribution,
};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::attachments::prepare_blob_encryption;
use crate::sync::deletions::purge_world::{ALICE_, CAROL_, ROOT, SUB, World as DeletionWorld};
use crate::sync::proj::projections_citations::UsedHeldCitations;
use crate::sync::projections::deletion::{
    FolderDeletionProvePorts, FolderDeletions, ProvenDeletions,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::remote_reset::{RemoteResetInput, clear_remote_sync_state};
use crate::sync::step_http::SyncStepProgress;
use crate::sync::steps::attach::step_attach_bind::settle_adopt_bindings_response;
use crate::sync::steps::attach::step_attach_detach::DetachRemovedSlotsStep;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_left_out_folder_attach_tests::upload_in_progress;
use crate::sync::steps::step_machine_attach_security_tests::{
    SEC_ENV, fixture_exec, sec_deps, sec_json_resp, seed_loro_doc,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_ctx, make_root_plan, signer_keys_for,
};
use crate::sync::tests::sync_folder_deletion_helpers::sign_deletion;
use crate::sync::trust::parse::trust_projection_parse::DocumentProjectionWire;
use crate::sync::trust::root_founders::Founders;
use crate::sync::trust::served_organization_tests::fixtures::NOW;
use crate::sync::trust::served_organization_tests::{
    DOCUMENT, FOLDER, HOME, World as OrgWorld, document_in,
};
use crate::sync::trust::vouched_users::accept_signed_document;
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, FixedClock, TestRng,
    build_signed_attachment_summary_json, seed_document_stub, staged_pending_attachment,
};

fn forged_stray_container_bundle(container_id: &str, org_id: &str, fake_hash: &str) -> Value {
    json!({
        "manifestHash": fake_hash,
        "state": {
            "containerId": container_id,
            "organizationId": org_id,
            "epoch": 99,
            "previousManifestHash": Value::Null,
            "eventHash": "f".repeat(64),
        },
        "event": {
            "eventHash": "f".repeat(64),
            "event": {
                "eventId": "ev-forged",
                "eventType": "container.grant",
                "objectKind": "container",
                "objectId": container_id,
                "organizationId": org_id,
                "signerUserId": "mallory",
                "signerDeviceId": "dev-mallory",
                "signerKeyFingerprint": "9".repeat(64),
                "signedAt": NOW,
            },
            "body": {
                "eventType": "container.grant",
                "grant": {
                    "subjectType": "user",
                    "subjectId": "mallory",
                    "accessLevel": "admin",
                }
            }
        }
    })
}

#[test]
fn container_projection_refuses_to_persist_uncited_history_bundles() {
    let mut world = OrgWorld::new();
    let home = make_root_plan(&mut TestRng(11), HOME, FOLDER, &world.alice);
    let mut proj = home.writer_projection.clone();
    let real_head = proj["path"].as_array().unwrap()[0].clone();
    let stray = forged_stray_container_bundle(FOLDER, HOME, &"a".repeat(64));
    proj["containerKeks"][0]["containerManifestHistory"] = json!([real_head, stray]);

    let signers = signer_keys_for(&[&world.alice]);
    let groups = StringMap::new();
    let _ = accept_container_projection(
        &mut world.db,
        crate::sync::ServedProjectionRef::from_wire(&proj),
        &world.alice.author,
        &signers,
        &groups,
        NOW,
    )
    .unwrap();

    let rows = list_container_verified_attribution(
        &mut world.db,
        VerifiedAccessObjectKind::Container,
        FOLDER,
    )
    .unwrap();
    assert_eq!(
        rows.len(),
        1,
        "only the real verified bundle may be stored: {rows:?}"
    );
    assert_eq!(rows[0].signer_user_id, world.alice.author.signer_user_id);
    assert!(
        !rows.iter().any(|r| r.signer_user_id == "mallory"),
        "uncited forged bundle leaked into verified ledger: {rows:?}"
    );
}

#[test]
fn document_projection_refuses_to_persist_uncited_container_history_bundles() {
    let mut world = OrgWorld::new();
    let home = make_root_plan(&mut TestRng(21), HOME, FOLDER, &world.alice);
    let mut doc = document_in(&world.alice, &home.writer_projection);
    let real_folder = home.writer_projection["path"].as_array().unwrap()[0].clone();
    let stray = forged_stray_container_bundle(FOLDER, HOME, &"b".repeat(64));
    doc["documentContainerManifestHistory"] = json!([real_folder, stray]);

    let signers = signer_keys_for(&[&world.alice]);
    let groups = StringMap::new();
    let founders = Founders::known_to(&world.alice.author, false);
    accept_signed_document(
        &mut world.db,
        &founders,
        DocumentProjectionWire::from_wire(&doc),
        &signers,
        &groups,
        NOW,
    )
    .unwrap();

    let ctr_rows = list_container_verified_attribution(
        &mut world.db,
        VerifiedAccessObjectKind::Container,
        FOLDER,
    )
    .unwrap();
    assert_eq!(
        ctr_rows.len(),
        1,
        "only verified folder bundle may be stored: {ctr_rows:?}"
    );
    assert_eq!(
        ctr_rows[0].signer_user_id,
        world.alice.author.signer_user_id
    );
    assert!(
        !ctr_rows.iter().any(|r| r.signer_user_id == "mallory"),
        "uncited container history leaked into verified ledger: {ctr_rows:?}"
    );
    let doc_rows = list_container_verified_attribution(
        &mut world.db,
        VerifiedAccessObjectKind::Document,
        DOCUMENT,
    )
    .unwrap();
    assert_eq!(
        doc_rows.len(),
        1,
        "verified document link event must be stored: {doc_rows:?}"
    );
}

#[test]
fn deletion_proof_persists_verified_delete_and_excludes_uncited_history_bundles() {
    let mut world = DeletionWorld::new();
    let folder = world.folder(SUB);
    let mut proof = sign_deletion(&mut SplitMixRng(0xDE1), &folder, &CAROL_.actor.author);
    let path = folder["path"].as_array().unwrap();
    let mut hist = world.states_behind(path, &[]);
    let org_id = path[0]["state"]["organizationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let stray = forged_stray_container_bundle(SUB, &org_id, &"c".repeat(64));
    hist.push(stray);
    proof["containerKeks"][0]["containerManifestHistory"] = json!(hist);

    let (keys, targets) = (ALICE_.actor.caller_keys(), StringMap::new());
    let (groups, signers) = (StringMap::new(), signer_keys_for(&[&ALICE_.actor]));
    let ctx = make_ctx(&ALICE_.actor, &keys, &targets, &groups, &signers);
    let people = &mut world.people;
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| people.send(request).unwrap());
    let mut proven = ProvenDeletions::default();
    let clock = FixedClock(1_775_200_000_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(0xDE2);
    let mut held = HeldProjectionCitations::default();
    let mut del_ports = FolderDeletionProvePorts {
        storage: &mut world.db,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held: &mut held,
    };
    FolderDeletions::new(
        [(SUB.to_owned(), proof)].into_iter().collect(),
        UsedHeldCitations::default(),
    )
    .prove(&mut del_ports, &ctx, None, &mut proven)
    .unwrap();
    assert!(proven.has(SUB));

    let sub_rows = list_container_verified_attribution(
        &mut world.db,
        VerifiedAccessObjectKind::Container,
        SUB,
    )
    .unwrap();
    assert!(
        sub_rows.iter().any(|r| r.event_type == "container.delete"
            && r.signer_user_id == CAROL_.actor.author.signer_user_id),
        "verified container.delete event must be persisted: {sub_rows:?}"
    );
    assert!(
        !sub_rows.iter().any(|r| r.signer_user_id == "mallory"),
        "uncited history bundle in deletion proof leaked into ledger: {sub_rows:?}"
    );
    let root_rows = list_container_verified_attribution(
        &mut world.db,
        VerifiedAccessObjectKind::Container,
        ROOT,
    )
    .unwrap();
    assert!(
        !root_rows.is_empty(),
        "verified path ancestors must be recorded"
    );
}

#[test]
fn detach_step_persists_verified_detach_row_in_blob_attribution_ledger() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, SEC_ENV.now_ms.try_into().unwrap()).unwrap();
    let mut rng = TestRng(0x42);
    let fx = AttachmentTestFixture::new(&mut rng);
    let mut exec = fixture_exec(&fx);
    let local_id = "loc-det-ledger";
    let doc_id = "33333333-4444-4555-8666-777777777778";
    let slot = "slot-det-1";
    let blob_id = "44444444-4444-4444-8444-444444444444";
    let binding_id = "55555555-5555-4555-8555-555555555555";
    seed_loro_doc(&mut db, local_id, doc_id, &[]);
    record_attachment_slots(
        &mut db,
        "note",
        local_id,
        doc_id,
        &[slot.to_owned()],
        SEC_ENV.now_iso,
    )
    .unwrap();
    let mut access = fx.access(&"a".repeat(64), &"b".repeat(64));
    access.organization_id = "org-1".to_owned();
    let listing = json!({ "attachments": [{
        "bindingId": binding_id, "blobId": blob_id, "slotId": slot,
        "documentManifestHash": "a".repeat(64), "bindingEvent": {}, "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "c".repeat(64), "targets": [] },
        "contentKeyBundle": { "contentKeyEpoch": 1 },
    }] });
    let ack = json!({
        "bindingId": binding_id,
        "blobId": blob_id,
        "documentId": doc_id,
        "slotId": slot,
    });
    let mut held = HeldProjectionCitations::default();
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);
    let mut step =
        DetachRemovedSlotsStep::new(local_id.to_owned(), doc_id.to_owned(), Value::Null, access);
    let (mut warmed, mut incoming) = (StringSet::new(), None);
    loop {
        match step.step(&mut deps, incoming.take(), &mut warmed).unwrap() {
            SyncStepProgress::Done(_) => break,
            SyncStepProgress::NeedHttp(req) if req.url.ends_with("/detach") => {
                incoming = Some(Ok(sec_json_resp(200, &ack)));
            }
            SyncStepProgress::NeedHttp(_) => {
                incoming = Some(Ok(sec_json_resp(200, &listing)));
            }
        }
    }

    let rows =
        list_blob_verified_attribution_for_document(&mut db, Some(doc_id), Some(local_id)).unwrap();
    assert_eq!(
        rows.len(),
        1,
        "detach ack must persist one ledger row: {rows:?}"
    );
    assert_eq!(rows[0].event_type, BlobAttributionEventType::Detach);
    assert_eq!(rows[0].blob_id, blob_id);
    assert_eq!(rows[0].binding_id, binding_id);
    assert_eq!(rows[0].binder_user_id, "user-test");
    assert_eq!(rows[0].binder_device_id, "dev-test");
}

fn seed_remote_reset_provenance_fixtures(
    db: &mut NativeSqliteConnection,
    old: (&str, &str, &str),
    other: (&str, &str, &str),
) {
    for (oid, cid, _) in [old, other] {
        let _ = db
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "containers" ("id","organization_id","local_created_at","local_updated_at")
                        VALUES (?1,?2,?3,?3)"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(cid.to_owned()),
                    SqlValue::Text(oid.to_owned()),
                    SqlValue::Text(NOW.to_owned()),
                ],
            })
            .unwrap();
    }
    for (lid, (_, cid, did)) in [("loc-old", old), ("loc-other", other)] {
        seed_document_stub(db, "documents", lid, did);
        let _ = db
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "document_container_projection" ("document_id","container_id","updated_at")
                        VALUES (?1,?2,?3)"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(did.to_owned()),
                    SqlValue::Text(cid.to_owned()),
                    SqlValue::Text(NOW.to_owned()),
                ],
            })
            .unwrap();
    }
    let mk_access = |kind: VerifiedAccessObjectKind, oid: &str, obj: &str, ch: &str| {
        let event_type = match kind {
            VerifiedAccessObjectKind::Container => "container.create",
            VerifiedAccessObjectKind::Document => "document.link",
        };
        VerifiedAccessEventAttributionRecord {
            object_kind: kind,
            object_id: obj.to_owned(),
            event_hash: ch.repeat(64),
            organization_id: oid.to_owned(),
            epoch: 1,
            manifest_hash: Some("m".repeat(64)),
            previous_manifest_hash: None,
            event_id: format!("ev-{obj}"),
            event_type: event_type.to_owned(),
            signer_user_id: "alice".to_owned(),
            signer_device_id: "dev-a".to_owned(),
            signer_key_fingerprint: "f".repeat(64),
            signed_at: NOW.to_owned(),
            detail_json: "{}".to_owned(),
            transparency: TransparencyProofCoords::default(),
        }
    };
    record_container_verified_attribution(
        db,
        &[
            mk_access(VerifiedAccessObjectKind::Container, old.0, old.1, "1"),
            mk_access(VerifiedAccessObjectKind::Container, other.0, other.1, "2"),
            mk_access(VerifiedAccessObjectKind::Document, old.0, old.2, "3"),
            mk_access(VerifiedAccessObjectKind::Document, other.0, other.2, "4"),
        ],
    )
    .unwrap();
    let mk_blob = |doc: &str, lid: &str, ch: &str| BlobVerifiedAttributionRecord {
        blob_id: format!("blob-{lid}"),
        event_hash: ch.repeat(64),
        document_id: doc.to_owned(),
        local_id: Some(lid.to_owned()),
        slot_id: "slot-1".to_owned(),
        binding_id: format!("bind-{lid}"),
        previous_binding_id: None,
        event_type: BlobAttributionEventType::Bind,
        binder_user_id: "alice".to_owned(),
        binder_device_id: "dev-a".to_owned(),
        binder_key_fingerprint: "f".repeat(64),
        binder_signed_at: NOW.to_owned(),
        uploader: Some(VerifiedBlobUploader {
            user_id: "alice".to_owned(),
            device_id: "dev-a".to_owned(),
            key_fingerprint: "f".repeat(64),
            signed_at: NOW.to_owned(),
            write_header_hash: None,
        }),
        document_manifest_hash: "m".repeat(64),
        transparency: TransparencyProofCoords::default(),
    };
    record_blob_verified_attribution(
        db,
        &[
            mk_blob(old.2, "loc-old", "5"),
            mk_blob(other.2, "loc-other", "6"),
        ],
    )
    .unwrap();
}

fn assert_adopted_bind_rejects_tampered_fields(
    deps: &mut crate::sync::steps::step_machine_attach_security_tests::TestDeps<'_>,
    active: &mut crate::sync::steps::attach::step_attach_stage::ActiveAttachmentUpload,
    genuine: &Value,
) {
    let mut tampered_prev = genuine.clone();
    tampered_prev["attachments"][0]["previousBindingId"] = json!("forged-prev-bind");
    let mut tampered_mh = genuine.clone();
    tampered_mh["attachments"][0]["documentManifestHash"] = json!("9".repeat(64));
    for (label, resp) in [
        ("previousBindingId", tampered_prev),
        ("documentManifestHash", tampered_mh),
    ] {
        let err = settle_adopt_bindings_response(
            deps,
            "doc-adopt",
            active,
            Ok(sec_json_resp(200, &resp)),
        )
        .unwrap_err();
        assert!(
            err.to_string().contains("bindingEvent body"),
            "{label}: {err}"
        );
    }
    assert_eq!(
        list_blob_verified_attribution_for_document(
            deps.storage,
            Some("doc-adopt"),
            Some("loc-adopt"),
        )
        .unwrap()
        .len(),
        0
    );
}

#[test]
fn adopted_bind_persists_verified_row_and_rejects_tampered_unsigned_wire_fields() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let mut rng = TestRng(0x61);
    let fx = AttachmentTestFixture::new(&mut rng);
    let mut exec = fixture_exec(&fx);
    let (mut held, mut blobs) = (HeldProjectionCitations::default(), MemoryBlobStore::new());

    let payload = b"adopted-attachment-body";
    let blob_id = "11111111-1111-4111-8111-111111111112";
    let bind_id = "22222222-2222-4222-8222-222222222223";
    let pending = staged_pending_attachment(
        "loc-adopt",
        "slot-1",
        "key-adopt",
        payload,
        blob_id,
        "stg-1",
    );
    upsert_pending_attachment(&mut db, &pending).unwrap();
    let content_key = [0x77_u8; 32];
    let plan = prepare_blob_encryption(
        &PureRustBulkCrypto,
        "org-1",
        blob_id,
        1,
        &content_key,
        &[0x33_u8; 12],
        &SliceBlobSource(payload),
    )
    .unwrap();
    let (doc_mh, ctr_mh) = ("a".repeat(64), "b".repeat(64));
    let access = fx.access(&doc_mh, &ctr_mh);
    let genuine = build_signed_attachment_summary_json(
        &fx,
        &mut rng,
        AttachmentBindingIds::new(blob_id, bind_id, "doc-adopt", "slot-1"),
        (&doc_mh, &ctr_mh),
        (&content_key, &plan),
    );
    let mut active = upload_in_progress(pending, payload, plan, access);
    active.binding_id = Some(bind_id.to_owned());
    let mut deps = sec_deps(&mut exec, &mut db, Some(&mut blobs), &mut rng, &mut held);

    assert_adopted_bind_rejects_tampered_fields(&mut deps, &mut active, &genuine);

    let retry = settle_adopt_bindings_response(
        &mut deps,
        "doc-adopt",
        &mut active,
        Ok(sec_json_resp(200, &genuine)),
    )
    .unwrap();
    assert!(!retry);
    let rows = list_blob_verified_attribution_for_document(
        deps.storage,
        Some("doc-adopt"),
        Some("loc-adopt"),
    )
    .unwrap();
    assert_eq!(
        rows.len(),
        1,
        "adopted bind must persist one ledger row: {rows:?}"
    );
    assert_eq!(rows[0].event_type, BlobAttributionEventType::Bind);
    assert_eq!(rows[0].document_manifest_hash, doc_mh);
    assert_eq!(rows[0].previous_binding_id, None);
    assert_eq!(rows[0].binder_user_id, "user-test");
    assert_eq!(
        rows[0].uploader.as_ref().map(|u| u.user_id.as_str()),
        Some("user-test")
    );
}

#[test]
fn remote_reset_clears_reset_provenance_rows_and_preserves_other_organizations() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let old = (
        "11111111-1111-4111-8111-111111111111",
        "33333333-3333-4333-8333-333333333333",
        "55555555-5555-4555-8555-555555555555",
    );
    let other = (
        "22222222-2222-4222-8222-222222222222",
        "44444444-4444-4444-8444-444444444444",
        "66666666-6666-4666-8666-666666666666",
    );
    seed_remote_reset_provenance_fixtures(&mut db, old, other);
    assert_eq!(
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Container, old.1)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Document, old.2)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        list_blob_verified_attribution_for_document(&mut db, Some(old.2), Some("loc-old"))
            .unwrap()
            .len(),
        1
    );

    let mut reset_rng = TestRng(0x71);
    let _ = clear_remote_sync_state(
        &mut db,
        &mut reset_rng,
        &RemoteResetInput {
            organization_id: old.0.to_owned(),
            replacement: None,
        },
        NOW,
    )
    .unwrap();

    assert_eq!(
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Container, old.1)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Document, old.2)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list_blob_verified_attribution_for_document(&mut db, Some(old.2), Some("loc-old"))
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Container, other.1)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Document, other.2)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        list_blob_verified_attribution_for_document(&mut db, Some(other.2), Some("loc-other"))
            .unwrap()
            .len(),
        1
    );
}
