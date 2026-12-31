//! Targeted Wave 8B security tests for carried v1 `signedBundle` verification,
//! local-root reconciliation creator gates, local SQLite & `externalAuthority`
//! group-policy warmup, and pinned root signer pre-warming.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;

use crate::test_support::TestRng;

use crate::sync::crawl::local_root_reconcile::{
    parse_container_projection_lineage, verify_root_reconciliation_target,
    verify_system_reconciliation_target,
};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::mutations::projection_verify::{
    DocumentProjectionWire, verify_document_writer_projection,
};
use crate::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::proj::projections_wire::decode_document_writer_projections_batch;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_peer_collect::collect_missing_projection_signer_users;
use crate::sync::runner::executor_peer_warmup::warm_pinned_root_signers_from_storage;
use crate::sync::runner::executor_trust::extract_document_projection_item;
use crate::sync::steps::step_machine_attach_security_tests::{SEC_ENV, sec_deps};
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_doc_fixture,
};

#[test]
fn projection_verify_accepts_carried_signed_bundle_and_refuses_forged_opening_hash() {
    let org_id = "11111111-2222-4333-8444-555555555555";
    let uid = "44444444-5555-4666-8777-888888888888";
    let did = "55555555-6666-4777-8888-999999999999";
    let doc_id = "33333333-4444-4555-8666-777777777777";
    let actor = TestActor::new(71, org_id, uid, did);
    let mut rng = TestRng(0x71);
    let (batch_json, _, _) =
        build_stale_ancestor_doc_fixture(&mut rng, &actor, org_id, doc_id, false);
    let held = HeldProjectionCitations::default();
    let decoded =
        decode_document_writer_projections_batch(&batch_json, &[doc_id.to_owned()], &held).unwrap();
    let mut proj = extract_document_projection_item(decoded.results, doc_id).unwrap();

    let mut signers = crate::sync::WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity::new(uid, did, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    );
    let groups = StringMap::new();
    verify_document_writer_projection(DocumentProjectionWire::from_wire(&proj), &signers, &groups)
        .unwrap();

    // Advance document manifest to epoch 2 via a signed `document.link` event
    // while carrying the epoch-1 `signedBundle` (non-rotating link).
    let v1_bundle = proj["documentManifest"].clone();
    let v1_mh = v1_bundle["manifestHash"].as_str().unwrap().to_owned();
    let leaf_id = proj["authorizingContainerPaths"][0]["containerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let leaf_path: Vec<String> = proj["authorizingContainerPaths"][0]["path"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["manifestHash"].as_str().unwrap().to_owned())
        .collect();
    let mid_bundle = &proj["authorizingContainerPaths"][0]["path"][1];
    let mid_id = mid_bundle["state"]["containerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mid_mh = mid_bundle["manifestHash"].as_str().unwrap().to_owned();
    // The link wraps the key for the folder that it adds.
    let mut mid_target = proj["contentKeyBundle"]["targets"][0].clone();
    mid_target["containerId"] = mid_bundle["state"]["containerId"].clone();
    mid_target["containerManifestHash"] = mid_bundle["manifestHash"].clone();
    mid_target["containerKeyEpochId"] = mid_bundle["state"]["containerKeyEpochId"].clone();
    let link_body = json!({
        "blobRewraps": [],
        "eventType": "document.link",
        "containerId": mid_id,
        "containerManifestHash": mid_mh,
    });
    let signed_link = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            organization_id: org_id,
            object_kind: "document",
            object_id: doc_id,
            event_id: "evt-doc-link-v2",
            event_type: "document.link",
            previous_manifest_hash: Some(&v1_mh),
            dependency_manifest_hashes: &leaf_path,
            body: &link_body,
            signed_at: "2026-04-07T00:00:09.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let mut linked_ids = vec![leaf_id.clone(), mid_id];
    linked_ids.sort();
    let v2_derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": doc_id, "organizationId": org_id, "epoch": 2,
        "previousManifestHash": v1_mh, "eventHash": signed_link.event_hash,
        "linkedContainerIds": linked_ids,
    }))
    .unwrap();
    let v2_bundle = json!({
        "event": {
            "body": link_body, "event": signed_link.event, "eventHash": signed_link.event_hash,
        },
        "manifest": v2_derived.manifest,
        "manifestHash": v2_derived.manifest_hash,
        "state": v2_derived.state,
    });
    proj["documentManifestHistory"] = json!([v1_bundle]);
    proj["documentManifest"] = v2_bundle;
    proj["documentKekTargets"]["linkSetManifestHash"] =
        Value::String(v2_derived.manifest_hash.clone());
    proj["contentKeyBundle"]["linkSetManifestHash"] = Value::String(v2_derived.manifest_hash);
    let targets = proj["contentKeyBundle"]["targets"].as_array_mut();
    targets.unwrap().push(mid_target);
    let verify = |p: &Value| {
        verify_document_writer_projection(DocumentProjectionWire::from_wire(p), &signers, &groups)
    };
    // Carried v1 signedBundle (signedBundle.linkSetManifestHash == v1_mh in verified history) passes.
    verify(&proj).unwrap();

    // Forging `signedBundle.linkSetManifestHash` outside verified history MUST fail.
    let mut forged_opening = proj.clone();
    forged_opening["contentKeyBundle"]["signedBundle"]["linkSetManifestHash"] =
        Value::String("f".repeat(64));
    let err = verify(&forged_opening).unwrap_err();
    assert!(
        err.to_string().contains(
            "signedBundle.linkSetManifestHash is not in verified document manifest chain"
        ),
        "unexpected error: {err}"
    );

    // Forging outer `contentKeyBundle.linkSetManifestHash` outside verified history MUST fail.
    let mut forged_outer = proj;
    forged_outer["contentKeyBundle"]["linkSetManifestHash"] = Value::String("e".repeat(64));
    let err2 = verify(&forged_outer).unwrap_err();
    assert!(
        err2.to_string().contains(
            "contentKeyBundle linkSetManifestHash is not in verified document manifest chain"
        ),
        "unexpected error: {err2}"
    );
}

#[test]
fn local_root_reconcile_enforces_creator_and_topology_gates() {
    let org_id = "org-rec";
    let alice = "user-alice";
    let bob = "user-bob";
    let make_bundle =
        |cid: &str, parent: Option<&str>, slot: Option<&str>, signer: &str, mh: &str| {
            json!({
                "manifestHash": mh,
                "state": {
                    "containerId": cid, "organizationId": org_id, "epoch": 1,
                    "parentContainerId": parent, "systemSlot": slot,
                    "previousManifestHash": Value::Null,
                },
                "event": {
                    "event": { "eventType": "container.create", "signerUserId": signer },
                },
            })
        };
    let root_b = make_bundle("root-1", None, None, alice, &"a".repeat(64));
    let sys_b = make_bundle(
        "sys-contacts",
        Some("root-1"),
        Some("sys_v1_contacts"),
        alice,
        &"b".repeat(64),
    );
    let root_proj = json!({ "path": [root_b.clone()], "containerKeks": [] });
    let root_lineage = parse_container_projection_lineage(&root_proj);
    let verified_root =
        verify_root_reconciliation_target(&root_lineage, "root-1", org_id, alice).unwrap();
    assert_eq!(verified_root.create_signer_user_id, alice);

    // Foreign creator MUST be refused for both root and system targets.
    let err_foreign_root =
        verify_root_reconciliation_target(&root_lineage, "root-1", org_id, bob).unwrap_err();
    assert!(
        err_foreign_root
            .to_string()
            .contains("refusing foreign root")
    );

    // A folder that has a parent MUST be refused as a root, whatever the path shows.
    let nested = make_bundle("nested", Some("root-1"), None, alice, &"d".repeat(64));
    for (path, reason) in [
        (json!([root_b.clone(), nested.clone()]), "path length 1"),
        (json!([nested]), "identity or topology mismatch"),
    ] {
        let projection = json!({ "path": path, "containerKeks": [] });
        let lineage = parse_container_projection_lineage(&projection);
        let err = verify_root_reconciliation_target(&lineage, "nested", org_id, alice).unwrap_err();
        assert!(err.to_string().contains(reason), "{err}");
    }

    let sys_proj = json!({ "path": [root_b.clone(), sys_b], "containerKeks": [] });
    let sys_lineage = parse_container_projection_lineage(&sys_proj);
    let verified_sys = verify_system_reconciliation_target(
        &sys_lineage,
        "sys-contacts",
        "root-1",
        org_id,
        "sys_v1_contacts",
        alice,
    )
    .unwrap();
    assert_eq!(verified_sys.system_slot.as_deref(), Some("sys_v1_contacts"));

    // Wrong systemSlot, wrong path length, or foreign leaf creator MUST be refused.
    assert!(
        verify_system_reconciliation_target(
            &sys_lineage,
            "sys-contacts",
            "root-1",
            org_id,
            "sys_v1_trash",
            alice,
        )
        .is_err()
    );
    assert!(
        verify_system_reconciliation_target(
            &root_lineage,
            "sys-contacts",
            "root-1",
            org_id,
            "sys_v1_contacts",
            alice,
        )
        .is_err()
    );
    let foreign_sys = json!({
        "path": [
            root_b,
            make_bundle("sys-contacts", Some("root-1"), Some("sys_v1_contacts"), bob, &"c".repeat(64)),
        ],
        "containerKeks": [],
    });
    let foreign_lineage = parse_container_projection_lineage(&foreign_sys);
    let err_foreign_sys = verify_system_reconciliation_target(
        &foreign_lineage,
        "sys-contacts",
        "root-1",
        org_id,
        "sys_v1_contacts",
        alice,
    )
    .unwrap_err();
    assert!(
        err_foreign_sys
            .to_string()
            .contains("refusing to fold local system container")
    );
}

#[test]
fn warm_pinned_root_signers_from_storage_registers_root_and_avoids_network_lookup() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let mut rng = TestRng(0x74);
    let alice = TestActor::new(74, "org-1", "alice", "dev-1");
    let peer = TestActor::new(75, "org-1", "bob", "dev-2");
    let mut exec = DefaultSyncLaneExecutor::new(alice.author, alice.caller_keys, "note", 7);
    let _ = upsert_trusted_user_identity_pin(
        &mut db,
        &TrustedUserIdentityPin {
            identity_trust_domain: SEC_ENV.api_origin.to_owned(),
            user_id: "bob".to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&peer.author.signer_public_key),
            signing_key_fingerprint: peer.signer_fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&peer.target.public_key),
            encapsulation_key_fingerprint: peer.target.key_fingerprint.clone(),
            first_seen_at: SEC_ENV.now_iso.to_owned(),
            provenance: IdentityPinProvenance::Observed,
        },
    )
    .unwrap();
    let proj_citing_root = json!({
        "path": [{
            "event": {
                "event": {
                    "signerUserId": "bob",
                    "signerDeviceId": "root",
                    "signerKeyFingerprint": peer.signer_fp,
                },
            },
        }],
    });
    let served = crate::sync::ServedProjectionRef::from_wire(&proj_citing_root);
    assert_eq!(
        collect_missing_projection_signer_users(served, exec.signer_public_keys()),
        vec!["bob".to_owned()]
    );
    let mut held = HeldProjectionCitations::default();
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);
    warm_pinned_root_signers_from_storage(&mut deps, None, &["bob".to_owned()]).unwrap();
    assert_eq!(
        collect_missing_projection_signer_users(served, deps.exec.signer_public_keys()),
        Vec::<String>::new()
    );
}

#[test]
fn executor_caches_evict_descendants_and_gate_cross_user_carry_over() {
    let alice = TestActor::new(81, "org-1", "alice", "dev-1");
    let bob = TestActor::new(82, "org-1", "bob", "dev-2");
    let mut exec =
        DefaultSyncLaneExecutor::new(alice.author.clone(), alice.caller_keys.clone(), "note", 1);
    exec.prime_verified_container_projection(
        "c-parent".to_owned(),
        json!({ "path": [{ "state": { "containerId": "c-parent" } }] }),
    );
    exec.prime_verified_container_projection(
        "c-child".to_owned(),
        json!({ "path": [
            { "state": { "containerId": "c-parent" } },
            { "state": { "containerId": "c-child" } },
        ]}),
    );
    exec.prime_verified_container_projection(
        "c-other".to_owned(),
        json!({ "path": [{ "state": { "containerId": "c-other" } }] }),
    );
    exec.prime_verified_doc_projection("doc-1".to_owned(), json!({ "documentId": "doc-1" }));
    assert!(exec.has_prefetched_doc_projection("doc-1"));

    let mut evict = StringSet::new();
    evict.insert("c-parent".to_owned());
    exec.evict_container_projections(&evict);
    assert!(
        exec.cached_verified_container_projection("c-parent")
            .is_none()
    );
    assert!(
        exec.cached_verified_container_projection("c-child")
            .is_none()
    );
    assert!(
        exec.cached_verified_container_projection("c-other")
            .is_some()
    );
    assert!(!exec.has_prefetched_doc_projection("doc-1"));

    let mut same_user = DefaultSyncLaneExecutor::new(alice.author, alice.caller_keys, "note", 1);
    same_user.carry_over_caches_from(&exec);
    assert!(
        same_user
            .cached_verified_container_projection("c-other")
            .is_some()
    );

    let mut diff_user = DefaultSyncLaneExecutor::new(bob.author, bob.caller_keys, "note", 2);
    diff_user.carry_over_caches_from(&exec);
    assert!(
        diff_user
            .cached_verified_container_projection("c-other")
            .is_none()
    );
}

struct FailOnMatchingSql {
    inner: NativeSqliteConnection,
    needle: &'static str,
}

impl tearleads_client::ports::StoragePort for FailOnMatchingSql {
    fn exec(
        &mut self,
        query: &tearleads_client::ports::SqlQuery,
    ) -> Result<tearleads_client::ports::SqlQueryResult, tearleads_client::ports::PortError> {
        if query.sql.contains(self.needle) {
            return Err(tearleads_client::ports::PortError::Io(
                "injected mid-fold failure".to_owned(),
            ));
        }
        self.inner.exec(query)
    }
}

#[test]
fn reconcile_local_container_rolls_back_atomically_on_mid_fold_storage_error() {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
    use tearleads_client::repos::containers::{
        ContainerRecord, VerifiedSessionRoot, get_container, upsert_container,
    };

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_780_272_000_000).unwrap();
    let now = "2026-06-01T00:00:00.000Z";
    for (id, parent_id, org_id, server_created_at) in [
        ("local-root", None, "", None),
        ("local-child", Some("local-root"), "", None),
        ("remote-root", None, "org-1", Some(now)),
    ] {
        upsert_container(
            &mut conn,
            &ContainerRecord {
                id: id.to_owned(),
                organization_id: org_id.to_owned(),
                parent_id: parent_id.map(str::to_owned),
                metadata_document_id: Some(format!("meta-{id}")),
                system_slot: None,
                display_name: Some(id.to_owned()),
                icon: None,
                effective_access_level: "admin".to_owned(),
                root_lane_member: parent_id.is_none(),
                local_created_at: now.to_owned(),
                local_updated_at: now.to_owned(),
                server_created_at: server_created_at.map(str::to_owned),
                server_updated_at: server_created_at.map(str::to_owned),
            },
        )
        .unwrap();
    }

    let verified = VerifiedSessionRoot {
        organization_id: "org-1".to_owned(),
        container_id: "remote-root".to_owned(),
        create_signer_user_id: "user-1".to_owned(),
        root_container_id: "remote-root".to_owned(),
        root_create_signer_user_id: "user-1".to_owned(),
        parent_id: None,
        system_slot: None,
    };
    let mut failing = FailOnMatchingSql {
        inner: conn,
        needle: r#"UPDATE "document_projection""#,
    };
    let into = crate::sync::crawl::local_root_reconcile_fold::FoldTarget {
        container_id: &verified.container_id,
        organization_id: &verified.organization_id,
        verified: Some(&verified),
        root_proof: None,
        place: None,
    };
    let err = crate::sync::crawl::local_root_reconcile_fold::fold_local_container(
        &mut failing,
        "local-root",
        &into,
        now,
    )
    .expect_err("injected mid-fold failure must abort reconciliation");
    assert!(matches!(err, crate::sync::SyncError::Port(_)));

    // Both verified_session_roots and earlier reparenting must be rolled back.
    let roots = failing
        .inner
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "verified_session_roots" WHERE container_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text("remote-root".to_owned())],
        })
        .unwrap();
    assert_eq!(roots.rows.len(), 0);
    let child = get_container(&mut failing.inner, "local-child")
        .unwrap()
        .unwrap();
    assert_eq!(child.parent_id.as_deref(), Some("local-root"));
    assert!(
        get_container(&mut failing.inner, "local-root")
            .unwrap()
            .is_some()
    );
}
