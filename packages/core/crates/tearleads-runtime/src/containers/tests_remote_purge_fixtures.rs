//! Multi-container document projection fixture builders backing [`crate::containers::tests_remote_purge`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use serde_json::{Value, json};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::{
    DocumentContentKeyTargetEnvelopeWire, DocumentDekWrapTarget,
    compute_document_content_key_target_hash, sign_document_content_key_bundle,
    wrap_document_dek_for_container,
};
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::containers::tests_remote_purge::folders::SignedFolders;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::HostRng;
use crate::sync::tests_live_sync_fixtures::{ContainerFixture, LiveActor, build_container_fixture};
use crate::test_host::NativeCallbackHost;

fn build_doc_event_bundle(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    (org_id, document_id, event_type): (&str, &str, &str),
    prev: Option<&str>,
    deps: &[String],
    linked: &[&str],
    (cid, cmh, epoch, ev_id, ts): (&str, &str, u64, &str, &str),
    actor: &LiveActor,
) -> (String, Value) {
    let body = json!({ "blobRewraps": [], "eventType": event_type, "containerId": cid, "containerManifestHash": cmh });
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: org_id,
            event_type,
            previous_manifest_hash: prev,
            dependency_manifest_hashes: deps,
            body: &body,
            event_id: ev_id,
            signed_at: ts,
        },
        &actor.author,
    )
    .unwrap();
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": document_id, "organizationId": org_id, "epoch": epoch,
        "previousManifestHash": prev, "eventHash": signed.event_hash, "linkedContainerIds": linked,
    }))
    .unwrap();
    let bundle = json!({
        "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
        "manifest": derived.manifest, "manifestHash": derived.manifest_hash, "state": derived.state,
    });
    (derived.manifest_hash, bundle)
}

struct DocProjectionIds<'a> {
    org_id: &'a str,
    document_id: &'a str,
    commitment: &'a str,
    target_hash: &'a str,
}

struct DocProjectionContainers<'a> {
    ancestors: &'a [&'a ContainerFixture],
    all: &'a [&'a ContainerFixture],
    active: &'a [&'a ContainerFixture],
}

struct DocProjectionKeys<'a> {
    target_refs: &'a [Value],
    wraps: &'a [DocumentContentKeyTargetEnvelopeWire],
    signed_bundle: &'a Value,
    bundle_hash: &'a str,
}

fn assemble_doc_projection(
    ids: &DocProjectionIds<'_>,
    head: (&str, &Value),
    history: &[(&str, &Value)],
    ctrs: &DocProjectionContainers<'_>,
    keys: &DocProjectionKeys<'_>,
) -> Value {
    let mut bundles_map: serde_json::Map<String, Value> = ctrs
        .ancestors
        .iter()
        .chain(ctrs.all)
        .map(|c| {
            (
                c.manifest_hash.clone(),
                to_served_access_manifest_bundle(&c.bundle).unwrap(),
            )
        })
        .collect();
    for &(mh, b) in history.iter().chain(std::iter::once(&head)) {
        bundles_map.insert(mh.to_owned(), to_served_access_manifest_bundle(b).unwrap());
    }
    let active_mhs: Vec<String> = ctrs
        .active
        .iter()
        .map(|c| c.manifest_hash.clone())
        .collect();
    let hist_mhs: Vec<&str> = history.iter().map(|&(mh, _)| mh).collect();
    json!({
        "bundles": bundles_map, "omittedBundles": [],
        "policyEvidenceByOrganization": { ids.org_id: { "organizationPayloads": [] } },
        "results": [{
            "documentId": ids.document_id,
            "projection": {
                "documentId": ids.document_id, "organizationId": ids.org_id, "documentManifest": head.0,
                "documentManifestHistory": hist_mhs, "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": ctrs.all.iter().map(|c| c.path_hashes()).collect::<Vec<_>>(),
                "authorizingContainerPaths": ctrs.active.iter().map(|c| c.proj_wire.clone()).collect::<Vec<_>>(),
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": ids.document_id, "linkSetManifestHash": head.0,
                    "documentKeyTargetHash": ids.target_hash, "linkedContainerManifestHashes": active_mhs,
                    "linkedContainerKeyEpochIds": ctrs.active.iter().map(|c| c.key_epoch_id.clone()).collect::<Vec<_>>(),
                    "targets": keys.target_refs,
                },
                "contentKeyBundle": {
                    "documentId": ids.document_id, "contentKeyEpoch": 1, "contentKeyCommitment": ids.commitment,
                    "linkSetManifestHash": head.0, "targetHash": ids.target_hash,
                    "signedBundle": keys.signed_bundle, "bundleHash": keys.bundle_hash,
                    "predecessorBridge": Value::Null, "sealedKeyring": Value::Null,
                    "targets": keys.wraps.iter().map(DocumentContentKeyTargetEnvelopeWire::to_json).collect::<Vec<_>>(),
                },
            },
        }],
    })
}

pub(crate) struct TrashPurgeProjections {
    pub(crate) shared_proj: Value,
    pub(crate) only_proj: Value,
    /// The server's answers for further documents in that folder, by id.
    pub(crate) others: Value,
    pub(crate) shared_after: Value,
    /// The server's answer for the folder that holds both documents.
    pub(crate) child_ctr_batch: Value,
    pub(crate) folders: SignedFolders,
    /// The signed heads from the root down to that folder.
    pub(crate) child_path: Vec<Value>,
}

fn wrap_dek_for_ctrs(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    document_id: &str,
    dek: &[u8; 32],
    ctrs: &[(&str, &ContainerFixture)],
) -> (
    Vec<DocumentContentKeyTargetEnvelopeWire>,
    Vec<Value>,
    String,
) {
    let wraps: Vec<_> = ctrs
        .iter()
        .map(|&(cid, ctr)| {
            wrap_document_dek_for_container(
                rng,
                &DocumentDekWrapTarget {
                    document_id,
                    content_key_epoch: 1,
                    container_id: cid,
                    container_manifest_hash: &ctr.manifest_hash,
                    container_key_epoch_id: &ctr.key_epoch_id,
                    container_key_epoch: 1,
                    container_public_key_b64: &ctr.key_pk_b64,
                },
                dek,
            )
            .unwrap()
        })
        .collect();
    let target_refs: Vec<Value> = wraps
        .iter()
        .map(DocumentContentKeyTargetEnvelopeWire::target_ref_json)
        .collect();
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(target_refs.clone())).unwrap();
    (wraps, target_refs, target_hash)
}

/// A document that `creator` created in the first folder and `mover` then moved to the
/// second one, which lies in the first.
pub(crate) fn build_moved_doc_projection(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    (org_id, document_id): (&str, &str),
    folders: [(&str, &ContainerFixture); 2],
    signers: (&LiveActor, &LiveActor),
) -> Value {
    sign_document_into_second(rng, (org_id, document_id), folders, signers, false)
}

/// The same before the last step, if `is_in_both`: the document lies in both folders.
pub(crate) fn sign_document_into_second(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    (org_id, document_id): (&str, &str),
    folders: [(&str, &ContainerFixture); 2],
    (creator, mover): (&LiveActor, &LiveActor),
    is_in_both: bool,
) -> Value {
    let [(from_id, from), (to_id, to)] = folders;
    let mut holding = folders.to_vec();
    holding.sort_by(|a, b| compare_canonical_strings(a.0, b.0));
    holding.retain(|(id, _)| is_in_both || *id == to_id);
    let heads: Vec<&ContainerFixture> = holding.iter().map(|(_, folder)| *folder).collect();
    let dek = [0x9A_u8; 32];
    let commitment = derive_document_content_key_commitment(document_id, 1, &dek).unwrap();
    let (wraps, refs, target_hash) = wrap_dek_for_ctrs(rng, document_id, &dek, &holding);
    let mut history: Vec<(String, Value)> = Vec::new();
    for (epoch, event, folder_id, folder, linked, signer) in [
        (1, "document.link", from_id, from, &[from_id][..], creator),
        (2, "document.link", to_id, to, &[from_id, to_id][..], mover),
        (3, "document.unlink", from_id, from, &[to_id][..], mover),
    ]
    .into_iter()
    .take(if is_in_both { 2 } else { 3 })
    {
        let mut linked = linked.to_vec();
        linked.sort_by(|a, b| compare_canonical_strings(a, b));
        let deps = if epoch == 1 { from } else { to }.path_hashes();
        let previous = history.last().map(|(hash, _)| hash.clone());
        history.push(build_doc_event_bundle(
            rng,
            (org_id, document_id, event),
            previous.as_deref(),
            &deps,
            &linked,
            (
                folder_id,
                &folder.manifest_hash,
                epoch,
                &format!("00000000-0000-4000-8000-00000000004{epoch}"),
                &format!("2026-04-07T00:00:0{epoch}.000Z"),
            ),
            signer,
        ));
    }
    let (head_hash, head) = history.pop().unwrap();
    let signed = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1, "documentId": document_id, "organizationId": org_id,
            "linkSetManifestHash": head_hash, "openingContainerManifestHashes": folder_heads(&heads),
            "authorizingManifestHashes": signed_paths(&heads), "contentKeyEpoch": 1,
            "contentKeyCommitment": commitment,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": mover.author.signer_user_id,
            "signerDeviceId": mover.author.signer_device_id,
            "signerKeyFingerprint": mover.signer_fp, "signedAt": "2026-04-07T00:00:03.000Z",
        }),
        &mover.author.signer_secret_key,
    )
    .unwrap();
    let earlier: Vec<_> = history.iter().map(|(h, b)| (h.as_str(), b)).collect();
    assemble_doc_projection(
        &DocProjectionIds {
            org_id,
            document_id,
            commitment: &commitment,
            target_hash: &target_hash,
        },
        (&head_hash, &head),
        &earlier,
        &DocProjectionContainers {
            ancestors: &[from],
            all: &[from, to],
            active: &heads,
        },
        &DocProjectionKeys {
            target_refs: &refs,
            wraps: &wraps,
            signed_bundle: &signed.signed_bundle,
            bundle_hash: &signed.bundle_hash,
        },
    )
}

fn signed_paths(containers: &[&ContainerFixture]) -> Vec<String> {
    let mut hashes: Vec<String> = containers.iter().flat_map(|c| c.path_hashes()).collect();
    hashes.sort_by(|a, b| compare_canonical_strings(a, b));
    hashes.dedup();
    hashes
}

/// A key is made for the document's own folders, not for those above them.
fn folder_heads(containers: &[&ContainerFixture]) -> Vec<String> {
    let mut hashes: Vec<String> = containers.iter().map(|c| c.manifest_hash.clone()).collect();
    hashes.sort_by(|a, b| compare_canonical_strings(a, b));
    hashes
}

/// The server's answer for a document whose only signed folder is this one.
pub(crate) fn sign_document_in(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    document_id: &str,
    (folder_id, folder): (&str, &ContainerFixture),
    ancestors: &[&ContainerFixture],
    actor: &LiveActor,
) -> Value {
    let dek_only = [0x9B_u8; 32];
    let comm_only = derive_document_content_key_commitment(document_id, 1, &dek_only).unwrap();
    let (wraps_o, refs_o, th_o) =
        wrap_dek_for_ctrs(rng, document_id, &dek_only, &[(folder_id, folder)]);
    let (mho, bo) = build_doc_event_bundle(
        rng,
        (org_id, document_id, "document.link"),
        None,
        &signed_paths(&[folder]),
        &[folder_id],
        (
            folder_id,
            &folder.manifest_hash,
            1,
            "00000000-0000-4000-8000-000000000036",
            "2026-04-07T00:00:00.000Z",
        ),
        actor,
    );
    let sb_o = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1, "documentId": document_id, "organizationId": org_id,
            "linkSetManifestHash": mho, "openingContainerManifestHashes": folder_heads(&[folder]),
            "authorizingManifestHashes": signed_paths(&[folder]), "contentKeyEpoch": 1, "contentKeyCommitment": comm_only,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id, "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:00.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    assemble_doc_projection(
        &DocProjectionIds {
            org_id,
            document_id,
            commitment: &comm_only,
            target_hash: &th_o,
        },
        (&mho, &bo),
        &[],
        &DocProjectionContainers {
            ancestors,
            all: &[folder],
            active: &[folder],
        },
        &DocProjectionKeys {
            target_refs: &refs_o,
            wraps: &wraps_o,
            signed_bundle: &sb_o.signed_bundle,
            bundle_hash: &sb_o.bundle_hash,
        },
    )
}

#[allow(clippy::too_many_lines)]
pub(crate) fn build_trash_purge_projections(
    host: &NativeCallbackHost,
    org_id: &str,
    [root_id, trash_id, parent_f, child_f, keep_f]: [&str; 5],
    (doc_shared, doc_only, others): (&str, &str, &[String]),
    (signed_slot, keep_is_in_trash): (Option<&str>, bool),
    actor: &LiveActor,
) -> TrashPurgeProjections {
    let mut rng = HostRng::new(host);
    let root = build_container_fixture(&mut rng, org_id, root_id, actor);
    let mut folder_in = |parent: (&str, &ContainerFixture), id: &str, slot: Option<&str>| {
        build_container_fixture_impl(&mut rng, org_id, id, Some(parent), slot, actor, None)
    };
    let trash = folder_in((root_id, &root), trash_id, signed_slot);
    let parent = folder_in((trash_id, &trash), parent_f, None);
    let child = folder_in((parent_f, &parent), child_f, None);
    let keep_parent = if keep_is_in_trash {
        (trash_id, &trash)
    } else {
        (root_id, &root)
    };
    let keep = folder_in(keep_parent, keep_f, None);
    let ancestors = [&root, &trash, &parent];
    let (child_ctr, keep_ctr) = (&child, &keep);
    let (ids, c0, c1) = if compare_canonical_strings(child_f, keep_f).is_lt() {
        ([child_f, keep_f], child_ctr, keep_ctr)
    } else {
        ([keep_f, child_f], keep_ctr, child_ctr)
    };
    let dek_shared = [0x9A_u8; 32];
    let comm_shared = derive_document_content_key_commitment(doc_shared, 1, &dek_shared).unwrap();
    let (wraps_s, refs_s, th_s) = wrap_dek_for_ctrs(
        &mut rng,
        doc_shared,
        &dek_shared,
        &[(ids[0], c0), (ids[1], c1)],
    );
    let sorted_mhs = signed_paths(&[c0, c1]);
    let (mh1, b1) = build_doc_event_bundle(
        &mut rng,
        (org_id, doc_shared, "document.link"),
        None,
        &signed_paths(&[c0]),
        &[ids[0]],
        (
            ids[0],
            &c0.manifest_hash,
            1,
            "00000000-0000-4000-8000-000000000033",
            "2026-04-07T00:00:00.000Z",
        ),
        actor,
    );
    let (mh2, b2) = build_doc_event_bundle(
        &mut rng,
        (org_id, doc_shared, "document.link"),
        Some(&mh1),
        &sorted_mhs,
        &ids,
        (
            ids[1],
            &c1.manifest_hash,
            2,
            "00000000-0000-4000-8000-000000000034",
            "2026-04-07T00:00:01.000Z",
        ),
        actor,
    );
    let sb_s = sign_document_content_key_bundle(
        &mut rng,
        &json!({
            "version": 1, "documentId": doc_shared, "organizationId": org_id,
            "linkSetManifestHash": mh2, "openingContainerManifestHashes": folder_heads(&[c0, c1]),
            "authorizingManifestHashes": sorted_mhs, "contentKeyEpoch": 1, "contentKeyCommitment": comm_shared,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id, "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:01.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let shared_proj = assemble_doc_projection(
        &DocProjectionIds {
            org_id,
            document_id: doc_shared,
            commitment: &comm_shared,
            target_hash: &th_s,
        },
        (&mh2, &b2),
        &[(&mh1, &b1)],
        &DocProjectionContainers {
            ancestors: &ancestors,
            all: &[c0, c1],
            active: &[c0, c1],
        },
        &DocProjectionKeys {
            target_refs: &refs_s,
            wraps: &wraps_s,
            signed_bundle: &sb_s.signed_bundle,
            bundle_hash: &sb_s.bundle_hash,
        },
    );
    let (mh3, b3) = build_doc_event_bundle(
        &mut rng,
        (org_id, doc_shared, "document.unlink"),
        Some(&mh2),
        &sorted_mhs,
        &[keep_f],
        (
            child_f,
            &child_ctr.manifest_hash,
            3,
            "00000000-0000-4000-8000-000000000035",
            "2026-04-07T00:00:02.000Z",
        ),
        actor,
    );
    let (wraps_a, refs_a, th_a) =
        wrap_dek_for_ctrs(&mut rng, doc_shared, &dek_shared, &[(keep_f, keep_ctr)]);
    let sb_a = sign_document_content_key_bundle(
        &mut rng,
        &json!({
            "version": 1, "documentId": doc_shared, "organizationId": org_id,
            "linkSetManifestHash": mh3, "openingContainerManifestHashes": folder_heads(&[keep_ctr]),
            "authorizingManifestHashes": signed_paths(&[keep_ctr]), "contentKeyEpoch": 1, "contentKeyCommitment": comm_shared,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id, "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:02.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let shared_after = assemble_doc_projection(
        &DocProjectionIds {
            org_id,
            document_id: doc_shared,
            commitment: &comm_shared,
            target_hash: &th_a,
        },
        (&mh3, &b3),
        &[(&mh1, &b1), (&mh2, &b2)],
        &DocProjectionContainers {
            ancestors: &ancestors,
            all: &[c0, c1],
            active: &[keep_ctr],
        },
        &DocProjectionKeys {
            target_refs: &refs_a,
            wraps: &wraps_a,
            signed_bundle: &sb_a.signed_bundle,
            bundle_hash: &sb_a.bundle_hash,
        },
    );
    let mut only_in_child = |id: &str| {
        sign_document_in(
            &mut rng,
            org_id,
            id,
            (child_f, child_ctr),
            &ancestors,
            actor,
        )
    };
    let only_proj = only_in_child(doc_only);
    let others = others
        .iter()
        .map(|id| (id.clone(), only_in_child(id)))
        .collect::<serde_json::Map<_, _>>();
    let child_ctr_batch = projection_batch(org_id, &[&root, &trash, &parent, &child]);
    let child_path = [&root, &trash, &parent, &child].map(|folder| folder.bundle.clone());
    let path = [root, trash, parent, child].map(Rc::new);
    let mut keep_path = path[..if keep_is_in_trash { 2 } else { 1 }].to_vec();
    keep_path.push(Rc::new(keep));
    let mut paths = vec![(keep_f, keep_path)];
    for (depth, id) in [root_id, trash_id, parent_f, child_f]
        .into_iter()
        .enumerate()
    {
        paths.push((id, path[..=depth].to_vec()));
    }
    TrashPurgeProjections {
        shared_proj,
        only_proj,
        others: Value::Object(others),
        shared_after,
        child_ctr_batch,
        folders: SignedFolders::new(org_id, actor, paths),
        child_path: child_path.to_vec(),
    }
}
