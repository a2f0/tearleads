//! Signed root and child container + metadata-document projection batch fixture
//! builders shared by live-sync and create-adoption tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, build_container_key_epoch_json, build_container_parent_wrap,
    build_container_user_wrap, derive_container_manifest_from_state, sign_access_event,
};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::host_bridge::HostRng;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, build_doc_projection_for_container,
};

#[allow(clippy::too_many_arguments)]
fn build_fixture_kek_entry(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    container_id: &str,
    key_epoch_id: &str,
    manifest_hash: &str,
    event_hash: &str,
    parent: Option<(&str, &ContainerFixture)>,
    kek: &[u8; 32],
    actor: &LiveActor,
) -> Value {
    let parent_keid = parent.map(|(_, p)| p.key_epoch_id.as_str());
    let key_epoch = build_container_key_epoch_json(
        container_id,
        key_epoch_id,
        1,
        manifest_hash,
        event_hash,
        parent_keid,
    );
    let mut targets_vec = Vec::new();
    let mut wraps_vec = Vec::new();
    if let Some((pid, p)) = parent {
        let p_keh = p.proj_wire["containerKeks"][0]["keyEpochHash"]
            .as_str()
            .unwrap();
        let (pw, pt) = build_container_parent_wrap(
            rng,
            key_epoch_id,
            manifest_hash,
            pid,
            &p.key_epoch_id,
            p_keh,
            &p.key_pk_b64,
            kek,
        )
        .unwrap();
        targets_vec.push(pt);
        wraps_vec.push(pw);
    }
    let (uw, _, ut) =
        build_container_user_wrap(rng, key_epoch_id, manifest_hash, &actor.target, kek).unwrap();
    targets_vec.push(ut);
    wraps_vec.push(uw);
    let targets = Value::Array(targets_vec);
    json!({
        "containerId": container_id, "accessManifestHash": manifest_hash,
        "containerKeyEpoch": 1, "containerKeyEpochId": key_epoch_id,
        "containerManifestHistory": [], "keyEpoch": key_epoch,
        "keyEpochHash": compute_container_key_epoch_hash(&key_epoch).unwrap(),
        "keyring": Value::Null,
        "keyTargetHash": compute_container_kek_recipient_target_hash(&targets).unwrap(),
        "parentContainerKeyEpochId": parent_keid,
        "recipientTargets": targets, "wraps": wraps_vec,
    })
}

fn build_container_fixture_impl(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    container_id: &str,
    parent: Option<(&str, &ContainerFixture)>,
    actor: &LiveActor,
) -> ContainerFixture {
    let kek = if parent.is_some() {
        [0x6E_u8; 32]
    } else {
        [0x4D_u8; 32]
    };
    let pair = derive_container_kek_wrapping_key_pair(container_id, &kek).unwrap();
    let key_pk_b64 = encode_canonical_base64(&pair.public_key);
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &kek).unwrap();
    let user_head = actor.target.referenced_user_device_head_json();
    let direct_grants = json!([{
        "subjectType": "user",
        "subjectId": actor.author.signer_user_id,
        "accessLevel": "admin",
    }]);
    let parent_cid = parent.map(|(pid, _)| pid);
    let parent_mh = parent.map(|(_, p)| p.manifest_hash.as_str());
    let meta_doc_id = format!("meta-{container_id}");
    let ctr_body = json!({
        "eventType": "container.create",
        "parentContainerId": parent_cid, "parentManifestHash": parent_mh,
        "metadataDocumentId": meta_doc_id, "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    });
    let deps: Vec<String> = parent_mh.map(str::to_owned).into_iter().collect();
    let ctr_signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: container_id,
            organization_id: org_id,
            event_type: "container.create",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &deps,
            body: &ctr_body,
            event_id: if parent.is_some() {
                "00000000-0000-4000-8000-000000000031"
            } else {
                "00000000-0000-4000-8000-000000000011"
            },
            signed_at: "2026-04-07T00:00:00.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let ctr_derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": container_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": ctr_signed.event_hash,
        "parentContainerId": parent_cid, "parentManifestHash": parent_mh,
        "metadataDocumentId": meta_doc_id, "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    }))
    .unwrap();
    let ctr_kek = build_fixture_kek_entry(
        rng,
        container_id,
        &key_epoch_id,
        &ctr_derived.manifest_hash,
        &ctr_signed.event_hash,
        parent,
        &kek,
        actor,
    );
    let bundle = json!({
        "event": { "body": ctr_body, "event": ctr_signed.event, "eventHash": ctr_signed.event_hash },
        "manifest": ctr_derived.manifest, "manifestHash": ctr_derived.manifest_hash,
        "state": ctr_derived.state,
    });
    let mut path_hashes = deps;
    path_hashes.push(ctr_derived.manifest_hash.clone());
    let mut keks = Vec::new();
    if let Some((_, p)) = parent {
        keks.push(p.proj_wire["containerKeks"][0].clone());
    }
    keks.push(ctr_kek);
    let proj_wire = json!({
        "containerId": container_id, "organizationId": org_id,
        "parentContainerId": parent_cid, "metadataDocumentId": meta_doc_id,
        "path": path_hashes, "containerKeks": keks,
    });
    ContainerFixture {
        manifest_hash: ctr_derived.manifest_hash,
        key_epoch_id,
        key_pk_b64,
        bundle,
        proj_wire,
    }
}

pub(crate) fn build_container_fixture(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    container_id: &str,
    actor: &LiveActor,
) -> ContainerFixture {
    build_container_fixture_impl(rng, org_id, container_id, None, actor)
}

pub(crate) fn build_adopted_child_projection_batch(
    host: &NativeCallbackHost,
    org_id: &str,
    parent_id: &str,
    child_id: &str,
    actor: &LiveActor,
) -> (Value, Value) {
    let mut rng = HostRng::new(host);
    let parent = build_container_fixture(&mut rng, org_id, parent_id, actor);
    let child = build_container_fixture_impl(
        &mut rng,
        org_id,
        child_id,
        Some((parent_id, &parent)),
        actor,
    );
    let mut bundles_map = serde_json::Map::new();
    bundles_map.insert(
        parent.manifest_hash.clone(),
        to_served_access_manifest_bundle(&parent.bundle).unwrap(),
    );
    bundles_map.insert(
        child.manifest_hash.clone(),
        to_served_access_manifest_bundle(&child.bundle).unwrap(),
    );
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(org_id.to_owned(), json!({ "organizationPayloads": [] }));
    let ctr_batch = json!({
        "bundles": bundles_map, "omittedBundles": [], "policyEvidenceByOrganization": policy_by_org,
        "results": [{ "containerId": child_id, "projection": child.proj_wire }],
    });
    let doc_batch = build_doc_projection_for_container(
        &mut rng,
        org_id,
        child_id,
        &child,
        Some(&parent),
        &format!("meta-{child_id}"),
        actor,
    )
    .projection;
    (ctr_batch, doc_batch)
}
