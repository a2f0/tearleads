//! Unit and end-to-end verification tests for `ReadDocumentAccessStepMachine`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_core::keying::base64::decode_canonical_base64;

use super::ReadDocumentAccessStepMachine;
use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{AttachmentEventSigner, prepare_blob_encryption};
use crate::sync::held_people_fixtures::two_danas;
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, content_key_bundle, document_projection, link_document,
};
use crate::sync::mutations::ContainerMutationAuthor;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::tests::sync_container_query_helpers::{
    encode_document_query_response, share_container_at,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::trust::served_organization_tests::fixtures::NOW;
use crate::sync::trust::served_organization_tests::{DOCUMENT, FOLDER, HOME, World, document_in};
use crate::test_support::{AttachmentBindingIds, AttachmentPlace, FixedClock, TestRng};

const ORIGIN: &str = "https://api.tearleads.test";
const BLOB_ID: &str = "66666666-6666-4666-8666-666666666666";
const BINDING_ID: &str = "binding-1";
const KEY: [u8; 32] = [0x5C; 32];
const BYTES: &[u8] = b"verified attachment payload";

fn make_signed_binding(
    author: &ContainerMutationAuthor,
    folder_proj: &Value,
    folder_key_epoch_id: &str,
    folder_public_key_b64: &str,
    document_id: &str,
    manifest_hash: &str,
) -> Value {
    let folder_hash = folder_proj["path"].as_array().unwrap().last().unwrap()["manifestHash"]
        .as_str()
        .unwrap();
    let (aes, source) = (&PureRustBulkCrypto, &SliceBlobSource(BYTES));
    let plan = prepare_blob_encryption(aes, HOME, BLOB_ID, 1, &KEY, &[7; 12], source).unwrap();
    let place = AttachmentPlace {
        signer: AttachmentEventSigner {
            signer_user_id: &author.signer_user_id,
            signer_device_id: &author.signer_device_id,
            signer_public_key: &author.signer_public_key,
            signer_secret_key: &author.signer_secret_key,
        },
        organization_id: HOME,
        container_id: FOLDER,
        container_key_epoch_id: folder_key_epoch_id,
        container_public_key: &decode_canonical_base64(folder_public_key_b64).unwrap(),
        extra_targets: &[],
    };
    place.listing(
        &mut TestRng(71),
        AttachmentBindingIds::new(BLOB_ID, BINDING_ID, document_id, "slot-1"),
        (manifest_hash, folder_hash),
        (&KEY, &plan),
    )
}

pub(super) fn ok_json(body: &Value) -> HttpResponse {
    json_resp(200, body)
}

pub(super) fn run_read(
    world: &mut World,
    exec: &mut crate::sync::executor::DefaultSyncLaneExecutor,
    document_id: &str,
    respond: impl Fn(&HttpRequest) -> HttpResponse,
) -> Result<Value, SyncError> {
    let mut http = DynamicMockHttp::new(respond);
    let clock = FixedClock(1_775_044_800_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut rng = TestRng(11);
    let mut machine = ReadDocumentAccessStepMachine::new(document_id.to_owned());
    run_step_machine_blocking(
        exec,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut world.db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        NOW,
        |deps, incoming| machine.step(deps, incoming),
    )
}

pub(super) fn incidents(world: &mut World) -> Vec<(String, String, Option<String>)> {
    list_security_incidents(&mut world.db, 20)
        .unwrap()
        .into_iter()
        .map(|i| (i.operation, i.code, i.object_id))
        .collect()
}

#[test]
fn verifies_signed_document_projection_and_active_attachment_binding() {
    let mut world = World::new();
    let home = make_root_plan(&mut TestRng(51), HOME, FOLDER, &world.alice);
    let doc = document_in(&world.alice, &home.writer_projection);
    let manifest_hash = doc["documentManifest"]["manifestHash"].as_str().unwrap();
    let listing = make_signed_binding(
        &world.alice.author,
        &home.writer_projection,
        &home.container_key_epoch_id,
        &home.container_key_public_key,
        DOCUMENT,
        manifest_hash,
    );
    let doc_resp = encode_document_query_response(&doc);
    let mut exec = world.lane();
    let shown = run_read(&mut world, &mut exec, DOCUMENT, |req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            doc_resp.clone()
        } else if req
            .url
            .ends_with(&format!("/documents/{DOCUMENT}/attachments"))
        {
            ok_json(&listing)
        } else {
            panic!("unexpected request: {}", req.url);
        }
    })
    .unwrap();
    assert_eq!(shown["status"], "read");
    assert_eq!(shown["currentManifestHash"], manifest_hash);
    assert_eq!(shown["contentKeyEpoch"], 1);
    assert_eq!(
        shown["authorizingContainerPaths"].as_array().unwrap().len(),
        1
    );
    let bindings = shown["activeAttachmentBindings"].as_array().unwrap();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0]["bindingId"], BINDING_ID);
    assert_eq!(bindings[0]["blobId"], BLOB_ID);
    assert_eq!(bindings[0]["slotId"], "slot-1");
    assert_eq!(bindings[0]["binderUserId"], "alice");
    assert_eq!(bindings[0]["binderDeviceId"], "dev-a");
    assert_eq!(bindings[0]["uploaderUserId"], "alice");
    assert_eq!(bindings[0]["uploaderDeviceId"], "dev-a");
    assert_eq!(incidents(&mut world), vec![]);

    let blob_rows =
        tearleads_client::repos::blob_attribution::list_blob_verified_attribution_by_blob_ids(
            &mut world.db,
            &[BLOB_ID.to_owned()],
        )
        .unwrap();
    assert_eq!(blob_rows.len(), 1);
    assert_eq!(blob_rows[0].binder_user_id, "alice");
    assert_eq!(
        blob_rows[0].uploader.as_ref().map(|u| u.user_id.as_str()),
        Some("alice")
    );
    let doc_events =
        tearleads_client::repos::container_attribution::list_container_verified_attribution(
            &mut world.db,
            tearleads_client::repos::container_attribution::VerifiedAccessObjectKind::Document,
            DOCUMENT,
        )
        .unwrap();
    assert_eq!(doc_events.len(), 1);
    assert_eq!(doc_events[0].event_type, "document.link");
    assert_eq!(doc_events[0].signer_user_id, "alice");
    let ctr_events =
        tearleads_client::repos::container_attribution::list_container_verified_attribution(
            &mut world.db,
            tearleads_client::repos::container_attribution::VerifiedAccessObjectKind::Container,
            FOLDER,
        )
        .unwrap();
    assert_eq!(ctr_events.len(), 1);
    assert_eq!(ctr_events[0].event_type, "container.create");
}

#[test]
fn refuses_tampered_document_manifest_and_records_incident() {
    let mut world = World::new();
    let home = make_root_plan(&mut TestRng(51), HOME, FOLDER, &world.alice);
    let mut doc = document_in(&world.alice, &home.writer_projection);
    doc["documentManifest"]["state"]["linkedContainerIds"] = json!(["ctr-forged"]);
    let doc_resp = encode_document_query_response(&doc);
    let mut exec = world.lane();
    let err = run_read(&mut world, &mut exec, DOCUMENT, |req| {
        assert!(req.url.ends_with("/documents/writer-projections/query"));
        doc_resp.clone()
    })
    .unwrap_err();
    assert!(
        tearleads_client::repos::container_attribution::list_container_verified_attribution(
            &mut world.db,
            tearleads_client::repos::container_attribution::VerifiedAccessObjectKind::Document,
            DOCUMENT,
        )
        .unwrap()
        .is_empty(),
        "tampered document manifest must not persist verified link attribution"
    );
    assert!(
        tearleads_client::repos::container_attribution::list_container_verified_attribution(
            &mut world.db,
            tearleads_client::repos::container_attribution::VerifiedAccessObjectKind::Container,
            FOLDER,
        )
        .unwrap()
        .is_empty(),
        "tampered document manifest must not persist verified container attribution"
    );
    assert!(matches!(err, SyncError::Keying(_)), "{err:?}");
    let recorded = incidents(&mut world);
    assert_eq!(recorded.len(), 1, "{recorded:?}");
    assert_eq!(recorded[0].2.as_deref(), Some(DOCUMENT));
}

#[test]
fn refuses_tampered_attachment_signature_write_header_or_duplicate_slot_and_records_incident() {
    for mode in ["bad_binding_sig", "bad_write_header", "duplicate_slot"] {
        let mut world = World::new();
        let home = make_root_plan(&mut TestRng(51), HOME, FOLDER, &world.alice);
        let doc = document_in(&world.alice, &home.writer_projection);
        let manifest_hash = doc["documentManifest"]["manifestHash"].as_str().unwrap();
        let mut listing = make_signed_binding(
            &world.alice.author,
            &home.writer_projection,
            &home.container_key_epoch_id,
            &home.container_key_public_key,
            DOCUMENT,
            manifest_hash,
        );
        match mode {
            "bad_binding_sig" => {
                listing["attachments"][0]["bindingEvent"]["event"]["signature"] = json!("AAAA");
            }
            "bad_write_header" => {
                listing["attachments"][0]["writeHeader"]["signature"] = json!("AAAA");
            }
            "duplicate_slot" => {
                let dup = listing["attachments"][0].clone();
                listing["attachments"].as_array_mut().unwrap().push(dup);
            }
            _ => unreachable!(),
        }
        let doc_resp = encode_document_query_response(&doc);
        let mut exec = world.lane();
        let err = run_read(&mut world, &mut exec, DOCUMENT, |req| {
            if req.url.ends_with("/documents/writer-projections/query") {
                doc_resp.clone()
            } else {
                ok_json(&listing)
            }
        })
        .unwrap_err();
        assert!(!matches!(err, SyncError::HttpStatus(_)), "{mode}: {err:?}");
        let recorded = incidents(&mut world);
        assert_eq!(recorded.len(), 1, "{mode}: {recorded:?}");
        assert_eq!(recorded[0].0, "document.info.attachments", "{mode}");
        assert_eq!(recorded[0].2.as_deref(), Some(DOCUMENT), "{mode}");
    }
}

#[test]
fn refetches_projection_once_on_newer_attachment_manifest_and_refuses_rollback_or_missing() {
    let mut world = World::new();
    let home = make_root_plan(&mut TestRng(51), HOME, FOLDER, &world.alice);
    let extra = make_root_plan(&mut TestRng(52), HOME, "ctr-extra", &world.alice);
    let mut rng = SplitMixRng(0xD0C);
    let first = link_document(&mut rng, &home.writer_projection, &world.alice, &KEY, None);
    let second = link_document(
        &mut rng,
        &extra.writer_projection,
        &world.alice,
        &KEY,
        Some(&first),
    );
    let b1 = content_key_bundle(
        &mut SplitMixRng(3),
        &first,
        &BundleSpec {
            signer: &world.alice,
            epoch: 1,
            key: &KEY,
            opening: &[&home.writer_projection],
            targets: &[&home.writer_projection],
        },
    );
    let b2 = content_key_bundle(
        &mut SplitMixRng(4),
        &second,
        &BundleSpec {
            signer: &world.alice,
            epoch: 2,
            key: &KEY,
            opening: &[&home.writer_projection, &extra.writer_projection],
            targets: &[&home.writer_projection, &extra.writer_projection],
        },
    );
    let p1 = document_projection(
        &first,
        &[&home.writer_projection],
        &[&home.writer_projection],
        &b1,
    );
    let both = [&home.writer_projection, &extra.writer_projection];
    let p2 = document_projection(&second, &both, &both, &b2);
    let doc_id = p2["documentId"].as_str().unwrap().to_owned();
    let m2 = p2["documentManifest"]["manifestHash"].as_str().unwrap();
    let listing_m2 = make_signed_binding(
        &world.alice.author,
        &home.writer_projection,
        &home.container_key_epoch_id,
        &home.container_key_public_key,
        &doc_id,
        m2,
    );
    let q1 = encode_document_query_response(&p1);
    let q2 = encode_document_query_response(&p2);
    let queries = Cell::new(0_usize);
    let mut exec = world.lane();
    let shown = run_read(&mut world, &mut exec, &doc_id, |req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            let n = queries.get() + 1;
            queries.set(n);
            if n == 1 { q1.clone() } else { q2.clone() }
        } else {
            ok_json(&listing_m2)
        }
    })
    .unwrap();
    assert_eq!(
        queries.get(),
        2,
        "must refetch projection once for newer attachment manifest"
    );
    assert_eq!(shown["currentManifestHash"], m2);
    assert_eq!(shown["contentKeyEpoch"], 2);
    assert_eq!(incidents(&mut world), vec![]);

    // Now that epoch 2 is checkpointed, serving epoch 1 must be refused as rollback.
    let err = run_read(&mut world, &mut exec, &doc_id, |_| q1.clone()).unwrap_err();
    assert!(matches!(err, SyncError::Keying(_)), "{err:?}");
    let recorded = incidents(&mut world);
    assert_eq!(recorded.len(), 1, "{recorded:?}");
    assert_eq!(recorded[0].1, "rollback");

    // Always serving the old projection while the attachment cites m2 must stop
    // after exactly one refetch (2 total projection queries) and record an incident.
    let mut fresh_world = World::new();
    let mut fresh_exec = fresh_world.lane();
    let missing_queries = Cell::new(0_usize);
    let err = run_read(&mut fresh_world, &mut fresh_exec, &doc_id, |req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            missing_queries.set(missing_queries.get() + 1);
            q1.clone()
        } else {
            ok_json(&listing_m2)
        }
    })
    .unwrap_err();
    assert_eq!(missing_queries.get(), 2, "must cap refetch at 1: {err:?}");
    let missing_incidents = incidents(&mut fresh_world);
    assert_eq!(missing_incidents.len(), 1, "{missing_incidents:?}");
    assert_eq!(missing_incidents[0].0, "document.info.attachments");
}

#[test]
fn accepts_vouched_collaborator_attachment_and_refuses_invented_collaborator() {
    for honest in [true, false] {
        let mut world = World::new();
        let home = make_root_plan(&mut TestRng(51), HOME, FOLDER, &world.alice);
        let [dana, invented] = two_danas(HOME);
        let shared = share_container_at(
            &mut SplitMixRng(99),
            &home.writer_projection,
            &world.alice,
            &dana.actor,
            "write",
            "2026-04-01T00:00:00.000Z",
        )
        .0;
        let doc = document_in(&world.alice, &shared);
        let manifest_hash = doc["documentManifest"]["manifestHash"].as_str().unwrap();
        let signer = if honest { &dana } else { &invented };
        let listing = make_signed_binding(
            &signer.actor.author,
            &shared,
            &home.container_key_epoch_id,
            &home.container_key_public_key,
            DOCUMENT,
            manifest_hash,
        );
        let doc_resp = encode_document_query_response(&doc);
        let mut exec = world.lane();
        let res = run_read(&mut world, &mut exec, DOCUMENT, |req| {
            if req.url.ends_with("/documents/writer-projections/query") {
                doc_resp.clone()
            } else if req
                .url
                .ends_with(&format!("/documents/{DOCUMENT}/attachments"))
            {
                ok_json(&listing)
            } else if let Some(resp) = signer.introduce(req) {
                resp
            } else {
                panic!("unexpected request: {}", req.url);
            }
        });
        if honest {
            let shown = res.unwrap();
            assert_eq!(shown["status"], "read");
            assert_eq!(incidents(&mut world), vec![]);
            assert!(
                get_effective_user_identity_pin(&mut world.db, ORIGIN, Some(HOME), dana.id())
                    .unwrap()
                    .is_some()
            );
        } else {
            assert!(res.is_err());
            let recorded = incidents(&mut world);
            assert_eq!(recorded.len(), 1, "{recorded:?}");
            assert_eq!(recorded[0].0, "document.info.attachments");
            assert!(
                get_effective_user_identity_pin(&mut world.db, ORIGIN, Some(HOME), dana.id())
                    .unwrap()
                    .is_none()
            );
        }
    }
}

#[test]
fn distinguishes_unavailable_document_from_auth_refusal() {
    let mut world = World::new();
    let home = make_root_plan(&mut TestRng(51), HOME, FOLDER, &world.alice);
    let doc = document_in(&world.alice, &home.writer_projection);
    let doc_resp = encode_document_query_response(&doc);
    let mut exec = world.lane();

    for status in [403_u16, 404] {
        let missing = json!({
            "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
            "results": [{ "documentId": DOCUMENT, "failure": { "status": status, "code": "not_found", "error": "no" } }],
        });
        let shown = run_read(&mut world, &mut exec, DOCUMENT, |_| ok_json(&missing)).unwrap();
        assert_eq!(shown, json!({ "status": "unavailable" }));

        let raw_err = run_read(&mut world, &mut exec, DOCUMENT, |_| {
            status_resp(status, &json!({ "code": "forbidden", "error": "denied" }))
        })
        .unwrap_err();
        assert!(matches!(raw_err, SyncError::HttpStatus(h) if h.status == status));
    }

    // 404 on /attachments maps to unavailable; 403 two_factor_required propagates.
    let unavail = run_read(&mut world, &mut exec, DOCUMENT, |req| {
        if req.url.ends_with("/attachments") {
            status_resp(404, &json!({ "error": "gone" }))
        } else {
            doc_resp.clone()
        }
    })
    .unwrap();
    assert_eq!(unavail, json!({ "status": "unavailable" }));

    let two_fa = run_read(&mut world, &mut exec, DOCUMENT, |req| {
        if req.url.ends_with("/attachments") {
            status_resp(
                403,
                &json!({ "code": "two_factor_required", "error": "2fa" }),
            )
        } else {
            doc_resp.clone()
        }
    })
    .unwrap_err();
    assert!(
        matches!(
            two_fa,
            SyncError::HttpStatus(ref h)
                if h.status == 403 && h.code.as_deref() == Some("two_factor_required")
        ),
        "{two_fa:?}"
    );
    assert_eq!(incidents(&mut world), vec![]);
}
