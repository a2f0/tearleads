//! Signed root and child container + metadata-document projection batch fixture
//! builders shared by live-sync and create-adoption tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::WriterKeyMap;
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
    build_container_group_wrap, build_container_key_epoch_json, build_container_parent_wrap,
    build_container_user_wrap, derive_container_manifest_from_state, sign_access_event,
};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::host_bridge::HostRng;
use crate::sync::tests_live_sync_fixtures::{
    ContainerFixture, DocProjectionFixture, LiveActor, build_doc_projection_for_container,
    trust_author,
};
use crate::test_host::NativeCallbackHost;

struct ContainerKeyEntryHead<'a> {
    container_id: &'a str,
    key_epoch_id: &'a str,
    manifest_hash: &'a str,
    event_hash: &'a str,
}

fn build_fixture_kek_entry(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    head: &ContainerKeyEntryHead<'_>,
    parent: Option<(&str, &ContainerFixture)>,
    kek: &[u8; 32],
    readers: &[Reader<'_>],
) -> Value {
    let parent_keid = parent.map(|(_, p)| p.key_epoch_id.as_str());
    let key_epoch = build_container_key_epoch_json(
        head.container_id,
        head.key_epoch_id,
        1,
        head.manifest_hash,
        head.event_hash,
        parent_keid,
    );
    let mut targets_vec = Vec::new();
    let mut wraps_vec = Vec::new();
    if let Some((pid, p)) = parent {
        let p_keks = p.proj_wire["containerKeks"].as_array().unwrap();
        let p_keh = p_keks.last().unwrap()["keyEpochHash"].as_str().unwrap();
        let (pw, pt) = build_container_parent_wrap(
            rng,
            head.key_epoch_id,
            head.manifest_hash,
            &tearleads_engine::sync::mutations::ParentContainerWrapTarget {
                container_id: pid,
                key_epoch_id: &p.key_epoch_id,
                key_epoch_hash: p_keh,
                public_key_b64: &p.key_pk_b64,
            },
            kek,
        )
        .unwrap();
        targets_vec.push(pt);
        wraps_vec.push(pw);
    }
    for reader in readers {
        let (wrap, target) = match reader {
            Reader::Admin(user) | Reader::Write(user) | Reader::Read(user) => {
                let (wrap, _, target) = build_container_user_wrap(
                    rng,
                    head.key_epoch_id,
                    head.manifest_hash,
                    user,
                    kek,
                )
                .unwrap();
                (wrap, target)
            }
            Reader::Group(group, _) => {
                build_container_group_wrap(rng, head.key_epoch_id, head.manifest_hash, group, kek)
                    .unwrap()
            }
        };
        targets_vec.push(target);
        wraps_vec.push(wrap);
    }
    let targets = Value::Array(targets_vec);
    json!({
        "containerId": head.container_id, "accessManifestHash": head.manifest_hash,
        "containerKeyEpoch": 1, "containerKeyEpochId": head.key_epoch_id,
        "containerManifestHistory": [], "keyEpoch": key_epoch,
        "keyEpochHash": compute_container_key_epoch_hash(&key_epoch).unwrap(),
        "keyring": Value::Null,
        "keyTargetHash": compute_container_kek_recipient_target_hash(&targets).unwrap(),
        "parentContainerKeyEpochId": parent_keid,
        "recipientTargets": targets, "wraps": wraps_vec,
    })
}

/// Whom a container fixture is shared with.
#[derive(Clone, Copy)]
pub(crate) enum Reader<'a> {
    /// A user with a direct admin grant.
    Admin(&'a UserEncryptionTarget),
    /// A user with a direct write grant.
    Write(&'a UserEncryptionTarget),
    /// A user with a direct read-only grant.
    Read(&'a UserEncryptionTarget),
    /// A group and its access level.
    Group(&'a GroupPrincipalPolicyRef, &'a str),
}

/// The `directGrants`, `referencedPrincipalHeads` and `referencedUserDeviceHeads`.
fn build_fixture_grants_and_heads(readers: &[Reader<'_>]) -> [Vec<Value>; 3] {
    let [mut grants, mut groups, mut users] = [const { Vec::new() }; 3];
    for reader in readers {
        let (kind, id, level) = match reader {
            Reader::Admin(user) => {
                users.push(user.referenced_user_device_head_json());
                ("user", &user.user_id, "admin")
            }
            Reader::Write(user) => {
                users.push(user.referenced_user_device_head_json());
                ("user", &user.user_id, "write")
            }
            Reader::Read(user) => {
                users.push(user.referenced_user_device_head_json());
                ("user", &user.user_id, "read")
            }
            Reader::Group(group, level) => {
                groups.push(group.referenced_principal_head_json());
                ("group", &group.principal_id, *level)
            }
        };
        grants.push(json!({ "subjectType": kind, "subjectId": id, "accessLevel": level }));
    }
    [grants, groups, users]
}

/// The key of a container fixture without a parent.
pub(crate) const ROOT_CONTAINER_KEK: [u8; 32] = [0x4D; 32];

/// A container that `actor` and `extra_reader` administer.
pub(crate) fn build_container_fixture_impl(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    container_id: &str,
    parent: Option<(&str, &ContainerFixture)>,
    system_slot: Option<&str>,
    actor: &LiveActor,
    extra_reader: Option<&LiveActor>,
) -> ContainerFixture {
    let other =
        extra_reader.filter(|reader| reader.author.signer_user_id != actor.author.signer_user_id);
    let readers = [Some(actor), other].into_iter().flatten();
    let readers: Vec<Reader<'_>> = readers.map(|r| Reader::Admin(&r.target)).collect();
    let author = &actor.author;
    build_shared_container_fixture(
        rng,
        org_id,
        container_id,
        parent,
        system_slot,
        author,
        &readers,
    )
}

/// The first state of a container that `author` shares with `readers`.
pub(crate) fn build_shared_container_fixture(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    container_id: &str,
    parent: Option<(&str, &ContainerFixture)>,
    system_slot: Option<&str>,
    author: &ContainerMutationAuthor,
    readers: &[Reader<'_>],
) -> ContainerFixture {
    let kek = if parent.is_some() {
        [0x6E_u8; 32]
    } else {
        ROOT_CONTAINER_KEK
    };
    build_container_with_key(
        rng,
        kek,
        &ContainerFixtureSpec {
            org_id,
            container_id,
            parent,
            system_slot,
        },
        author,
        readers,
    )
}

pub(crate) struct ContainerFixtureSpec<'a> {
    pub(crate) org_id: &'a str,
    pub(crate) container_id: &'a str,
    pub(crate) parent: Option<(&'a str, &'a ContainerFixture)>,
    pub(crate) system_slot: Option<&'a str>,
}

/// As [`build_shared_container_fixture`], with the key `kek`.
pub(crate) fn build_container_with_key(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    kek: [u8; 32],
    spec: &ContainerFixtureSpec<'_>,
    author: &ContainerMutationAuthor,
    readers: &[Reader<'_>],
) -> ContainerFixture {
    let ContainerFixtureSpec {
        org_id,
        container_id,
        parent,
        system_slot,
    } = *spec;
    let pair = derive_container_kek_wrapping_key_pair(container_id, &kek).unwrap();
    let key_pk_b64 = encode_canonical_base64(&pair.public_key);
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &kek).unwrap();
    let [direct_grants, group_heads, user_heads] = build_fixture_grants_and_heads(readers);
    let parent_cid = parent.map(|(pid, _)| pid);
    let parent_mh = parent.map(|(_, p)| p.manifest_hash.as_str());
    let meta_doc_id = format!("meta-{container_id}");
    let ctr_body = json!({
        "eventType": "container.create",
        "parentContainerId": parent_cid, "parentManifestHash": parent_mh,
        "metadataDocumentId": meta_doc_id, "systemSlot": system_slot,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": group_heads, "referencedUserDeviceHeads": user_heads,
    });
    let deps = parent.map_or_else(Vec::new, |(_, p)| p.path_hashes());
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
        author,
    )
    .unwrap();
    let ctr_derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": container_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": ctr_signed.event_hash,
        "parentContainerId": parent_cid, "parentManifestHash": parent_mh,
        "metadataDocumentId": meta_doc_id, "systemSlot": system_slot,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": group_heads, "referencedUserDeviceHeads": user_heads,
    }))
    .unwrap();
    let ctr_kek = build_fixture_kek_entry(
        rng,
        &ContainerKeyEntryHead {
            container_id,
            key_epoch_id: &key_epoch_id,
            manifest_hash: &ctr_derived.manifest_hash,
            event_hash: &ctr_signed.event_hash,
        },
        parent,
        &kek,
        readers,
    );
    let bundle = json!({
        "event": { "body": ctr_body, "event": ctr_signed.event, "eventHash": ctr_signed.event_hash },
        "manifest": ctr_derived.manifest, "manifestHash": ctr_derived.manifest_hash,
        "state": ctr_derived.state,
    });
    let mut path_hashes = deps;
    path_hashes.push(ctr_derived.manifest_hash.clone());
    let mut keks = parent.map_or_else(Vec::new, |(_, p)| {
        p.proj_wire["containerKeks"].as_array().unwrap().clone()
    });
    keks.push(ctr_kek);
    let proj_wire = json!({
        "containerId": container_id, "organizationId": org_id,
        "parentContainerId": parent_cid, "metadataDocumentId": meta_doc_id,
        "path": path_hashes, "containerKeks": keks,
    });
    let above = parent.map_or_else(Vec::new, |(_, p)| {
        [&p.above[..], std::slice::from_ref(&p.bundle)].concat()
    });
    let mut signers = parent.map_or_else(WriterKeyMap::default, |(_, p)| p.signers.clone());
    trust_author(&mut signers, author);
    ContainerFixture {
        manifest_hash: ctr_derived.manifest_hash,
        key_epoch_id,
        key_pk_b64,
        bundle,
        above,
        proj_wire,
        signers,
    }
}

pub(crate) fn build_container_fixture(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    container_id: &str,
    actor: &LiveActor,
) -> ContainerFixture {
    build_container_fixture_impl(rng, org_id, container_id, None, None, actor, None)
}

/// The server's answer for the container that `path` ends at.
pub(crate) fn projection_batch(org_id: &str, path: &[&ContainerFixture]) -> Value {
    let mut bundles_map = serde_json::Map::new();
    for container in path {
        bundles_map.insert(
            container.manifest_hash.clone(),
            to_served_access_manifest_bundle(&container.bundle).unwrap(),
        );
    }
    let projection = &path.last().unwrap().proj_wire;
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(org_id.to_owned(), json!({ "organizationPayloads": [] }));
    json!({
        "bundles": bundles_map, "omittedBundles": [], "policyEvidenceByOrganization": policy_by_org,
        "results": [{ "containerId": projection["containerId"], "projection": projection }],
    })
}

pub(crate) fn build_system_child_projection_batch(
    host: &NativeCallbackHost,
    org_id: &str,
    root_id: &str,
    child_id: &str,
    system_slot: &str,
    root_actor: &LiveActor,
    child_actor: &LiveActor,
) -> Value {
    let mut rng = HostRng::new(host);
    let root = build_container_fixture_impl(
        &mut rng,
        org_id,
        root_id,
        None,
        None,
        root_actor,
        Some(child_actor),
    );
    let child = build_container_fixture_impl(
        &mut rng,
        org_id,
        child_id,
        Some((root_id, &root)),
        Some(system_slot),
        child_actor,
        Some(root_actor),
    );
    projection_batch(org_id, &[&root, &child])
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
        None,
        actor,
        None,
    );
    let ctr_batch = projection_batch(org_id, &[&parent, &child]);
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

/// Builds a folder batch (with its signed `metadataDocument`) and a note inside it.
/// The folder is signed below `above`, root first.
pub(crate) fn build_folder_with_note_and_metadata(
    host: &NativeCallbackHost,
    org_id: &str,
    container_id: &str,
    document_id: &str,
    above: &[(&str, &ContainerFixture)],
    actor: &LiveActor,
) -> (Value, DocProjectionFixture) {
    let mut rng = HostRng::new(host);
    let above_it = above.last().copied();
    let parent = above_it.map(|(_, parent)| parent);
    let ctr =
        build_container_fixture_impl(&mut rng, org_id, container_id, above_it, None, actor, None);
    let note = build_doc_projection_for_container(
        &mut rng,
        org_id,
        container_id,
        &ctr,
        parent,
        document_id,
        actor,
    );
    let meta_doc_id = format!("meta-{container_id}");
    let meta = build_doc_projection_for_container(
        &mut rng,
        org_id,
        container_id,
        &ctr,
        parent,
        &meta_doc_id,
        actor,
    );
    let path = above.iter().map(|(_, folder)| *folder).chain([&ctr]);
    let mut folder = projection_batch(org_id, &path.collect::<Vec<_>>());
    add_metadata_document(&mut folder, &meta.projection);
    (folder, note)
}

/// Adds the document that holds a folder's name, as its own batch serves it, to the
/// batch of the folder.
pub(crate) fn add_metadata_document(folder: &mut Value, document: &Value) {
    let bundles = folder["bundles"].as_object_mut().unwrap();
    for (hash, bundle) in document["bundles"].as_object().unwrap() {
        bundles.insert(hash.clone(), bundle.clone());
    }
    folder["results"][0]["metadataDocument"] = document["results"][0]["projection"].clone();
}
