#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::verified_manifests::list_object_manifest_bundles;
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};

use super::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_group_policy, make_root_plan, signer_keys_for,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::unwrap_container_kek_from_wrap;
use crate::sync::hex_lower;
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::{
    ContainerRotationPlanInput, ContainerShareRecipient, build_container_rekey_plan,
    build_container_share_plan, create_container, derive_document_link_set_manifest_from_state,
    revoke_container, share_container,
};
use crate::sync::proj::projections_bundle_parse::parse_document_content_key_bundle_wire;
use crate::sync::projections::{
    ContainerBundleVerificationContext, DocumentBundleVerificationContext,
    verify_container_manifest_bundle, verify_document_link_set_bundle,
    verify_signed_document_content_key_bundle,
};
use crate::sync::projections_wire::{
    HeldProjectionCitations, complete_served_access_manifest_bundle,
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

fn path_evidence_for_verify(proj: &Value) -> Value {
    Value::Array(
        proj["path"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| json!({ "manifestHash": b["manifestHash"], "state": b["state"] }))
            .collect(),
    )
}

#[test]
fn create_container_with_metadata_document_verifies_and_persists_atomically() {
    let dir = TempTestDir::new("ctr-create");
    let mut db = open_chacha_db(&dir, "client.db", 1);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(11);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);

    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();

    let mut http = DynamicMockHttp::new(respond_create_with_metadata);
    let clock = FixedClock(1_000);
    let created = {
        let mut client = authed_mock_client(&mut http, &clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(
            &mut db,
            &mut client,
            &crypto,
            &mut rng,
            &mut held,
        );
        let spec = crate::sync::mutations::CreateContainerSpec {
            container_id: Some("ctr-child"),
            metadata_document_id: Some("doc-meta-child"),
            system_slot: None,
            initial_group_grants: &[],
        };
        create_container(
            &mut lane,
            root.writer_projection.clone(),
            &spec,
            &ctx,
            &mut known_keks,
        )
        .unwrap()
    };
    assert_eq!(created.ack.container.container_id, "ctr-child");
    assert_eq!(created.ack.metadata_document.id, "doc-meta-child");
    verify_created_container_and_persistence(
        &mut db,
        &alice,
        &root.writer_projection,
        &created,
        &http.requests[0].body.clone().unwrap(),
        ctx.now_iso,
    );
}

fn respond_create_with_metadata(
    req: &tearleads_client::ports::HttpRequest,
) -> tearleads_client::ports::HttpResponse {
    assert!(req.url.ends_with("/containers/with-metadata-document"));
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let ctr_ack = ack_from_mutation_request(&body["container"], None, None, Some("ctr-root"), None);
    let meta_req = &body["metadataDocument"];
    let meta_ev = &meta_req["event"];
    let meta_body = &meta_req["body"];
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(meta_ev).unwrap()).unwrap(),
    ));
    let meta_derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": meta_ev["objectId"],
        "organizationId": meta_ev["organizationId"],
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": ev_hash,
        "linkedContainerIds": [meta_body["containerId"]],
    }))
    .unwrap();
    let meta_full = json!({
        "event": { "body": meta_body, "event": meta_ev, "eventHash": ev_hash },
        "manifest": meta_derived.manifest,
        "manifestHash": meta_derived.manifest_hash,
        "state": meta_derived.state,
    });
    let meta_digest = compute_access_manifest_bundle_digest(
        &to_served_access_manifest_bundle(&meta_full).unwrap(),
    )
    .unwrap();
    json_resp(
        201,
        &json!({
            "container": ctr_ack,
            "metadataDocument": {
                "id": meta_ev["objectId"],
                "bundleDigest": meta_digest,
                "contentKeyEpoch": 1,
                "eventHash": ev_hash,
                "manifestHash": meta_derived.manifest_hash,
                "targetHash": meta_req["contentKeyBundle"]["targetHash"],
                "createdAt": "2026-04-01T00:00:00.000Z",
            },
        }),
    )
}

fn verify_created_container_and_persistence(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    alice: &UserActor,
    root_proj: &Value,
    created: &crate::sync::mutations::CreatedContainerResult,
    sent: &Value,
    now_iso: &str,
) {
    let child_bundle = created.writer_projection["path"]
        .as_array()
        .unwrap()
        .last()
        .unwrap();
    let parent_path_ev = path_evidence_for_verify(root_proj);
    let verified_ctr = verify_container_manifest_bundle(
        db,
        &ContainerBundleVerificationContext {
            bundle: child_bundle,
            signer_public_key: &alice.author.signer_public_key,
            previous_manifest: None,
            previous_container_path: None,
            parent_container_path: Some(&parent_path_ev),
            destination_parent_container_path: None,
            principal_policies: None,
            persist_checkpoint: false,
            now_iso,
        },
    )
    .unwrap();
    assert_eq!(verified_ctr.container_id, "ctr-child");

    let mut ckb_resp = sent["metadataDocument"]["contentKeyBundle"].clone();
    ckb_resp["documentId"] = Value::String("doc-meta-child".to_owned());
    let ckb_wire = parse_document_content_key_bundle_wire(&ckb_resp).unwrap();
    let verified_ckb = verify_signed_document_content_key_bundle(
        &ckb_wire,
        &alice.author.signer_public_key,
        OrganizationId::new("org-1"),
        false,
    )
    .unwrap();
    assert_eq!(verified_ckb.content_key_epoch, 1);

    let child_path_ev = path_evidence_for_verify(&created.writer_projection);
    let meta_rows =
        list_object_manifest_bundles(db, "org-1", "document", "doc-meta-child", 16).unwrap();
    let meta_completed = complete_served_access_manifest_bundle(
        &serde_json::from_str(&meta_rows[0].bundle_json).unwrap(),
    )
    .unwrap();
    let verified_doc = verify_document_link_set_bundle(
        db,
        &DocumentBundleVerificationContext {
            bundle: &meta_completed,
            signer_public_key: &alice.author.signer_public_key,
            target_container_path: &child_path_ev,
            previous_manifest: None,
            authorizing_paths: None,
            principal_policies: None,
            historical: false,
            persist_checkpoint: false,
            now_iso,
        },
    )
    .unwrap();
    assert_eq!(verified_doc.document_id, "doc-meta-child");
    let cp_ctr = get_access_manifest_checkpoint(db, "container", "org-1", "ctr-child")
        .unwrap()
        .unwrap();
    let cp_doc = get_access_manifest_checkpoint(db, "document", "org-1", "doc-meta-child")
        .unwrap()
        .unwrap();
    let row = get_container(db, "ctr-child").unwrap().unwrap();
    assert_eq!(cp_ctr.manifest_hash, created.ack.container.manifest_hash);
    assert_eq!(
        cp_doc.manifest_hash,
        created.ack.metadata_document.manifest_hash
    );
    assert_eq!(row.parent_id.as_deref(), Some("ctr-root"));
}

#[test]
fn share_user_and_group_revoke_and_tampered_ack_refusal() {
    let dir = TempTestDir::new("ctr-share-revoke");
    let mut db = open_chacha_db(&dir, "client.db", 2);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(23);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let (grp_pol, grp_sk, grp_ep_id) = make_group_policy(&mut rng, "grp-1", &["bob"]);
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);

    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([
        ("alice".to_owned(), alice.target.clone()),
        ("bob".to_owned(), bob.target.clone()),
    ]);
    let group_policies = StringMap::from([("grp-1".to_owned(), grp_pol.clone())]);
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(2_000);

    assert_tampered_share_ack_refused(
        &mut open_chacha_db(&dir, "tampered.db", 3),
        &mut rng,
        &mut held,
        &clock,
        &root,
        &bob,
        &ctx,
        &mut known_keks,
    );

    // Honest share with Bob + URL-encoded readModelCursor query parameter.
    let prev_state_share = root.head.state.clone();
    let mut http = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&prev_state_share), None, None, None),
        )
    });
    let share_ack = {
        let mut client = authed_mock_client(&mut http, &clock);
        share_container(
            &mut crate::sync::mutations::SyncLanePorts::new(
                &mut db,
                &mut client,
                &crypto,
                &mut rng,
                &mut held,
            ),
            "ctr-root",
            root.writer_projection.clone(),
            &ContainerShareRecipient::User {
                target: &bob.target,
                access_level: "write",
            },
            Some("cur&bad=1#frag"),
            &ctx,
            &mut known_keks,
        )
        .unwrap()
    };
    assert_eq!(share_ack.manifest_epoch, 2);
    assert!(
        http.requests[0]
            .url
            .ends_with("/containers/ctr-root/share?readModelCursor=cur%26bad%3D1%23frag")
    );

    // Prove Bob can unwrap the shared container KEK!
    let sent_share = http.requests[0].body.clone().unwrap();
    let bob_wrap = sent_share["wraps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["recipientId"].as_str() == Some("bob"))
        .unwrap();
    let bob_kek = unwrap_container_kek_from_wrap(
        &bob.kem_sk,
        bob_wrap["recipientKeyFingerprint"].as_str().unwrap(),
        bob_wrap["kemCipherText"].as_str().unwrap(),
        bob_wrap["wrappedKey"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(*bob_kek, *root.container_kek);

    // Group share plan wraps KEK to group encapsulation key cleanly!
    verify_group_share_and_bob_revoke(
        &mut db,
        &mut rng,
        &mut held,
        &clock,
        &root,
        &grp_pol,
        &grp_sk,
        &grp_ep_id,
        &share_ack,
        &sent_share["wraps"],
        &ctx,
        &mut known_keks,
    );
}

#[allow(clippy::too_many_arguments)]
fn assert_tampered_share_ack_refused(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    root: &crate::sync::mutations::ContainerCreatePlan,
    bob: &UserActor,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<zeroize::Zeroizing<[u8; 32]>>,
) {
    // Rekey to epoch 2 so the projection carries a real keyring and passes parse_kek_ack,
    // exercising assert_acknowledged_keyring_hash's "replaced its unchanged keyring" refusal.
    let crypto = PureRustBulkCrypto;
    let root_v2 = build_container_rekey_plan(
        &crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &root.writer_projection,
            keyring_entries_override: None,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let prev_s_bad = root_v2.head.state.clone();
    let mut http_bad = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ack = ack_from_mutation_request(&body, Some(&prev_s_bad), None, None, None);
        ack["containerKek"]["keyringHash"] = json!("a".repeat(64));
        json_resp(200, &ack)
    });
    let mut client = authed_mock_client(&mut http_bad, clock);
    let mut lane = crate::sync::mutations::SyncLanePorts::new(db, &mut client, &crypto, rng, held);
    let bad_err = share_container(
        &mut lane,
        "ctr-root",
        root_v2.writer_projection,
        &ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "write",
        },
        None,
        ctx,
        known_keks,
    )
    .unwrap_err();
    assert!(
        matches!(&bad_err, SyncError::Crypto(msg) if msg.contains("replaced its unchanged keyring")),
        "expected replaced unchanged keyring error, got {bad_err:?}"
    );
}

#[allow(clippy::too_many_arguments)]
fn verify_group_share_and_bob_revoke(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    root: &crate::sync::mutations::ContainerCreatePlan,
    grp_pol: &crate::sync::mutations::GroupPrincipalPolicyRef,
    grp_sk: &[u8],
    grp_ep_id: &str,
    share_ack: &crate::sync::mutations::ContainerMutationAck,
    shared_wraps: &Value,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<zeroize::Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    let grp_recipient = ContainerShareRecipient::Group {
        policy: grp_pol,
        access_level: "read",
    };
    let checkpoints = RecipientCheckpoints::none();
    let grp_plan = build_container_share_plan(
        crypto,
        rng,
        &crate::sync::mutations::ContainerSharePlanInput::from_context(
            crate::sync::mutations::ContainerProjectionWire::from_wire(&root.writer_projection),
            &grp_recipient,
            ctx,
            &checkpoints,
            known_keks,
        ),
    )
    .unwrap();
    let grp_wrap = grp_plan
        .head
        .wraps
        .iter()
        .find(|w| w["recipientKind"].as_str() == Some("group"))
        .unwrap();
    assert_eq!(grp_wrap["recipientKeyEpochId"].as_str(), Some(grp_ep_id));
    let grp_kek = unwrap_container_kek_from_wrap(
        grp_sk,
        grp_wrap["recipientKeyFingerprint"].as_str().unwrap(),
        grp_wrap["kemCipherText"].as_str().unwrap(),
        grp_wrap["wrappedKey"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(*grp_kek, *root.container_kek);

    let mut shared_proj = root.writer_projection.clone();
    let share_rows =
        list_object_manifest_bundles(db, "org-1", "container", "ctr-root", 16).unwrap();
    let share_bundle = complete_served_access_manifest_bundle(
        &serde_json::from_str(&share_rows[0].bundle_json).unwrap(),
    )
    .unwrap();
    shared_proj["path"] = json!([share_bundle]);
    shared_proj["containerKeks"][0]["accessManifestHash"] = json!(share_ack.manifest_hash);
    shared_proj["containerKeks"][0]["containerManifestHistory"] =
        json!([root.writer_projection["path"][0].clone()]);
    shared_proj["containerKeks"][0]["keyTargetHash"] =
        json!(share_ack.container_kek.key_target_hash);
    shared_proj["containerKeks"][0]["recipientTargets"] = Value::Null;
    shared_proj["containerKeks"][0]["wraps"] = shared_wraps.clone();
    let rev_prev_state = share_bundle["state"].clone();
    let mut http_rev = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&rev_prev_state), None, None, None),
        )
    });
    let revoked = {
        let mut client_rev = authed_mock_client(&mut http_rev, clock);
        let mut lane =
            crate::sync::mutations::SyncLanePorts::new(db, &mut client_rev, crypto, rng, held);
        revoke_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(&shared_proj),
            "user",
            "bob",
            ctx,
            known_keks,
        )
        .unwrap()
    };
    assert_eq!(revoked.ack.primary.manifest_epoch, 3);
    assert_eq!(revoked.ack.primary.container_kek.container_key_epoch, 2);
    let rev_sent = http_rev.requests[0].body.clone().unwrap();
    let wraps = rev_sent["wraps"].as_array().unwrap();
    assert!(!wraps.iter().any(|w| w["recipientId"] == "bob"));
}
