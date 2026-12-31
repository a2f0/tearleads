//! Summary target-hash forgery, read-only co-linked folder, and torn-read retry
//! tests for [`super::ReadDocumentAccessStepMachine`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::PortError;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::tests::{incidents, ok_json, run_read};
use super::view::{
    ProjectionSummaryOutcome, map_attachment_verification_incident, show_document_access,
    verify_projection_summary_fields,
};
use crate::sync::SyncError;
use crate::sync::attachments::BlobAttachmentSummaryWire;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::documents::document_access_parse::{
    parse_document_access_display, parse_projection_summary_inputs,
    projection_has_document_manifest,
};
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, content_key_bundle, document_projection, link_document,
};
use crate::sync::tests::sync_container_query_helpers::{
    encode_document_query_response, share_container_at,
};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::sync::trust::served_organization_tests::{DOCUMENT, FOLDER, HOME, World, document_in};
use crate::test_support::TestRng;

const KEY: [u8; 32] = [0x5C; 32];

#[test]
fn refuses_forged_kek_targets_and_content_key_target_hash_and_records_incident() {
    type TamperCase = (&'static str, fn(&mut Value));
    let cases: [TamperCase; 8] = [
        ("forged documentKeyTargetHash", |doc| {
            doc["documentKekTargets"]["documentKeyTargetHash"] = json!("0".repeat(64));
        }),
        ("forged documentKekTargets.targets", |doc| {
            doc["documentKekTargets"]["targets"][0]["containerKeyEpoch"] = json!(99);
        }),
        (
            "missing documentKekTargets.targets containerKeyEpoch",
            |doc| {
                doc["documentKekTargets"]["targets"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("containerKeyEpoch");
            },
        ),
        ("non-string documentKekTargets.targets containerId", |doc| {
            doc["documentKekTargets"]["targets"][0]["containerId"] = json!(42);
        }),
        ("forged linkedContainerKeyEpochIds", |doc| {
            doc["documentKekTargets"]["linkedContainerKeyEpochIds"] = json!(["forged-epoch"]);
        }),
        ("forged linkedContainerManifestHashes", |doc| {
            doc["documentKekTargets"]["linkedContainerManifestHashes"] = json!(["0".repeat(64)]);
        }),
        ("forged documentKekTargets.linkSetManifestHash", |doc| {
            doc["documentKekTargets"]["linkSetManifestHash"] = json!("a".repeat(64));
        }),
        ("forged contentKeyBundle.targetHash", |doc| {
            doc["contentKeyBundle"]["targetHash"] = json!("f".repeat(64));
        }),
    ];
    for (label, tamper) in cases {
        let mut world = World::new();
        let home = make_root_plan(&mut TestRng(21), HOME, FOLDER, &world.alice);
        let mut doc = document_in(&world.alice, &home.writer_projection);
        tamper(&mut doc);
        let doc_resp = encode_document_query_response(&doc);
        let mut exec = world.lane();
        let err = run_read(&mut world, &mut exec, DOCUMENT, |req| {
            assert!(
                req.url.ends_with("/documents/writer-projections/query"),
                "{label}: unexpected request {}",
                req.url
            );
            doc_resp.clone()
        })
        .unwrap_err();
        assert!(
            matches!(
                err,
                SyncError::Keying(ref r)
                    if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
            ),
            "{label}: {err:?}"
        );
        let recorded = incidents(&mut world);
        assert_eq!(recorded.len(), 1, "{label}: {recorded:?}");
        assert_eq!(recorded[0].0, "document.sync", "{label}");
        assert_eq!(recorded[0].2.as_deref(), Some(DOCUMENT), "{label}");
    }
}

#[test]
fn read_only_member_with_unreadable_colinked_folder_succeeds_with_null_doc_target_hash() {
    let mut world = World::new();
    let home = make_root_plan(&mut TestRng(61), HOME, FOLDER, &world.alice);
    let private_extra = make_root_plan(&mut TestRng(62), HOME, "ctr-private", &world.alice);
    let mut rng = SplitMixRng(0x63);
    let first = link_document(&mut rng, &home.writer_projection, &world.alice, &KEY, None);
    let second = link_document(
        &mut rng,
        &private_extra.writer_projection,
        &world.alice,
        &KEY,
        Some(&first),
    );
    let both = [&home.writer_projection, &private_extra.writer_projection];
    let bundle = content_key_bundle(
        &mut SplitMixRng(64),
        &second,
        &BundleSpec {
            signer: &world.alice,
            epoch: 2,
            key: &KEY,
            opening: &both,
            targets: &both,
        },
    );
    // Simulate a read-only member who can open `home` but not `private_extra`:
    // the API omits `private_extra` from authorizingContainerPaths and serves
    // linkedContainerPublicPaths: [] while keeping both targets in documentKekTargets.
    let mut readonly_proj = document_projection(&second, &both, &both, &bundle);
    readonly_proj["authorizingContainerPaths"] = json!([home.writer_projection.clone()]);
    readonly_proj["linkedContainerPublicPaths"] = json!([]);

    let doc_id = readonly_proj["documentId"].as_str().unwrap().to_owned();
    let doc_resp = encode_document_query_response(&readonly_proj);
    let mut exec = world.lane();
    let shown = run_read(&mut world, &mut exec, &doc_id, |req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            doc_resp.clone()
        } else {
            ok_json(&json!({ "attachments": [] }))
        }
    })
    .unwrap();
    assert_eq!(shown["status"], "read");
    assert_eq!(shown["documentKeyTargetHash"], Value::Null);
    assert_eq!(shown["documentKekTargetCount"], 1);
    assert_eq!(shown["linkedContainerKeyEpochCount"], 1);
    assert_eq!(shown["linkedContainerManifestCount"], 1);
    assert_eq!(shown["contentKeyTargetCount"], 2);
    assert_eq!(
        shown["contentKeyTargetHash"],
        readonly_proj["contentKeyBundle"]["targetHash"]
    );
    assert_eq!(incidents(&mut world), vec![]);
}

#[test]
fn refetches_once_on_torn_kek_targets_and_refuses_without_incident_if_persistent() {
    let mut world = World::new();
    let home = make_root_plan(&mut TestRng(71), HOME, FOLDER, &world.alice);
    let bob = UserActor::new(&mut TestRng(72), HOME, "user-bob", "dev-bob");
    let home_v2 = share_container_at(
        &mut SplitMixRng(73),
        &home.writer_projection,
        &world.alice,
        &bob,
        "read",
        "2026-04-01T00:00:00.000Z",
    )
    .0;
    let doc_v1 = link_document(
        &mut SplitMixRng(74),
        &home.writer_projection,
        &world.alice,
        &KEY,
        None,
    );
    let bundle = content_key_bundle(
        &mut SplitMixRng(75),
        &doc_v1,
        &BundleSpec {
            signer: &world.alice,
            epoch: 1,
            key: &KEY,
            opening: &[&home.writer_projection],
            targets: &[&home.writer_projection],
        },
    );
    let old_proj = document_projection(
        &doc_v1,
        &[&home.writer_projection],
        &[&home.writer_projection],
        &bundle,
    );
    let fresh_proj = document_projection(
        &doc_v1,
        &[&home_v2],
        &[&home.writer_projection, &home_v2],
        &bundle,
    );
    let mut torn_proj = fresh_proj.clone();
    torn_proj["documentKekTargets"] = old_proj["documentKekTargets"].clone();

    let doc_id = fresh_proj["documentId"].as_str().unwrap().to_owned();
    let torn_resp = encode_document_query_response(&torn_proj);
    let fresh_resp = encode_document_query_response(&fresh_proj);

    // Torn-then-fresh: refetches once and succeeds with zero incidents.
    let queries = Cell::new(0_usize);
    let mut exec = world.lane();
    let shown = run_read(&mut world, &mut exec, &doc_id, |req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            let n = queries.get() + 1;
            queries.set(n);
            if n == 1 {
                torn_resp.clone()
            } else {
                fresh_resp.clone()
            }
        } else {
            ok_json(&json!({ "attachments": [] }))
        }
    })
    .unwrap();
    assert_eq!(queries.get(), 2);
    assert_eq!(shown["status"], "read");
    assert_eq!(
        shown["documentKeyTargetHash"],
        fresh_proj["documentKekTargets"]["documentKeyTargetHash"]
    );
    assert_eq!(incidents(&mut world), vec![]);

    // Persistent torn read: stops after 2 queries, refuses as non-Keying, records 0 incidents.
    let mut world2 = World::new();
    let mut exec2 = world2.lane();
    let persistent_queries = Cell::new(0_usize);
    let err = run_read(&mut world2, &mut exec2, &doc_id, |req| {
        assert!(req.url.ends_with("/documents/writer-projections/query"));
        persistent_queries.set(persistent_queries.get() + 1);
        torn_resp.clone()
    })
    .unwrap_err();
    assert_eq!(persistent_queries.get(), 2);
    assert!(!matches!(err, SyncError::Keying(_)), "{err:?}");
    assert!(
        err.to_string()
            .contains("disagrees with verified container head"),
        "{err}"
    );
    assert_eq!(incidents(&mut world2), vec![]);
}

fn dummy_binding(slot_id: &str, binding_id: &str, blob_id: &str) -> BlobAttachmentSummaryWire {
    BlobAttachmentSummaryWire {
        binding_id: binding_id.to_owned(),
        blob_id: blob_id.to_owned(),
        slot_id: slot_id.to_owned(),
        previous_binding_id: None,
        document_manifest_hash: "m-2".to_owned(),
        binding_event: json!({}),
        write_header: json!({}),
        blob_kek_targets: json!({}),
        write_authorization: json!({}),
        content_key_bundle: json!({}),
        content_key_epoch: 1,
        bytes_missing: false,
    }
}

#[test]
fn show_document_access_projects_verified_fields_and_sorts_bindings() {
    let (leaf_hash, root_hash) = ("c".repeat(64), "b".repeat(64));
    let target = json!({
        "containerId": "ctr-sub", "containerManifestHash": leaf_hash,
        "containerKeyEpochId": "k-sub", "containerKeyEpoch": 4,
    });
    let target_hash = compute_document_content_key_target_hash(&json!([target.clone()])).unwrap();
    let proj = json!({
        "documentManifest": {
            "manifestHash": "m-2",
            "manifest": { "epoch": 2, "referencedPrincipalHeads": [{ "principalId": "g-1" }] },
            "state": { "epoch": 2, "previousManifestHash": "m-1", "linkedContainerIds": ["ctr-sub"] },
        },
        "documentManifestHistory": [{ "manifestHash": "m-1" }],
        "documentContainerManifestHistory": [{ "manifestHash": root_hash }, { "manifestHash": leaf_hash }],
        "documentManifestContainerPaths": [[{ "manifestHash": leaf_hash }]],
        "authorizingContainerPaths": [{
            "containerId": "ctr-sub", "organizationId": "org-1",
            "path": [
                { "manifestHash": root_hash, "state": { "containerId": "ctr-root", "organizationId": "org-1", "containerKeyEpochId": "k-root", "containerKeyPublicKey": "AAAA" } },
                { "manifestHash": leaf_hash, "state": { "containerId": "ctr-sub", "organizationId": "org-1", "containerKeyEpochId": "k-sub", "containerKeyPublicKey": "BBBB" } },
            ],
            "containerKeks": [
                { "containerKeyEpoch": 1, "containerKeyEpochId": "k-root" },
                { "containerKeyEpoch": 4, "containerKeyEpochId": "k-sub" },
            ],
        }],
        "contentKeyBundle": { "contentKeyEpoch": 3, "targetHash": target_hash, "targets": [target.clone()] },
        "documentKekTargets": {
            "documentKeyTargetHash": target_hash, "linkSetManifestHash": "m-2",
            "linkedContainerKeyEpochIds": ["k-sub"], "linkedContainerManifestHashes": [leaf_hash],
            "targets": [target],
        },
    });
    let inputs = parse_projection_summary_inputs(&proj).unwrap();
    let ProjectionSummaryOutcome::Verified(summary) =
        verify_projection_summary_fields(&inputs).unwrap()
    else {
        panic!("expected verified summary");
    };
    let display = parse_document_access_display(&proj);
    let shown = show_document_access(
        &display,
        &summary,
        &[
            dummy_binding("z-slot", "bind-z", "blob-z"),
            dummy_binding("a-slot", "bind-a", "blob-a"),
        ],
    );
    assert_eq!(shown["status"], "read");
    assert_eq!(shown["currentManifestHash"], "m-2");
    assert_eq!(shown["previousManifestHash"], "m-1");
    assert_eq!(shown["manifestEpoch"], 2);
    assert_eq!(shown["referencedPrincipalCount"], 1);
    assert_eq!(shown["contentKeyEpoch"], 3);
    assert_eq!(shown["contentKeyTargetHash"], target_hash);
    assert_eq!(shown["documentKeyTargetHash"], target_hash);
    assert_eq!(shown["documentContainerManifestHistoryCount"], 2);
    assert_eq!(shown["documentManifestHistoryCount"], 1);
    assert_eq!(shown["documentManifestContainerPathCount"], 1);
    assert_eq!(
        shown["authorizingContainerPaths"],
        json!([{
            "containerId": "ctr-sub",
            "containerKeyEpoch": 4,
            "containerKeyEpochId": "k-sub",
            "leafManifestHash": leaf_hash,
            "organizationId": "org-1",
            "pathLength": 2,
        }])
    );
    assert_eq!(
        shown["activeAttachmentBindings"],
        json!([
            { "bindingId": "bind-a", "blobId": "blob-a", "slotId": "a-slot" },
            { "bindingId": "bind-z", "blobId": "blob-z", "slotId": "z-slot" },
        ])
    );
    assert!(projection_has_document_manifest(&proj, "m-2"));
    assert!(!projection_has_document_manifest(&proj, "m-3"));
}

#[test]
fn maps_crypto_and_protocol_attachment_errors_to_keying_incidents() {
    let expect_code = |err: SyncError, want: KeyingVerificationCode| {
        let mapped = map_attachment_verification_incident(&err);
        assert!(matches!(
            mapped,
            Some(SyncError::Keying(ref r)) if r.kind == KeyingRefusalKind::Verification(want)
        ));
    };
    expect_code(
        SyncError::crypto("adopted bindingEvent ML-DSA-87 signature invalid"),
        KeyingVerificationCode::SignatureMismatch,
    );
    expect_code(
        SyncError::crypto("attachment binding cites unverified document manifest m-9"),
        KeyingVerificationCode::MissingDependency,
    );
    expect_code(
        SyncError::protocol("duplicate slotId 'a' in document attachments response"),
        KeyingVerificationCode::DuplicateEntry,
    );
    assert!(
        map_attachment_verification_incident(&SyncError::Port(PortError::Network(
            "offline".into()
        )))
        .is_none()
    );
}
