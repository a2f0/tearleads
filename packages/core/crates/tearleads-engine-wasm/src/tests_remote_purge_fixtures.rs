//! Multi-container document projection fixture builders backing [`crate::tests_remote_purge`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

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

use crate::host_bridge::HostRng;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync_fixtures::{ContainerFixture, LiveActor, build_container_fixture};

fn build_link_bundle(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    (org_id, document_id): (&str, &str),
    prev: Option<&str>,
    deps: &[String],
    linked: &[&str],
    (cid, cmh, epoch, ev_id, ts): (&str, &str, u64, &str, &str),
    actor: &LiveActor,
) -> (String, Value) {
    let body = json!({ "blobRewraps": [], "eventType": "document.link", "containerId": cid, "containerManifestHash": cmh });
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: org_id,
            event_type: "document.link",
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

fn assemble_multi_ctr_projection(
    (org_id, document_id, commitment, target_hash): (&str, &str, &str, &str),
    (mh1, mh2, doc_bundle_1, doc_bundle_2): (&str, &str, &Value, &Value),
    (ctrs, ctr_mhs, target_refs, wraps): (
        &[ContainerFixture],
        &[String],
        &[Value],
        &[DocumentContentKeyTargetEnvelopeWire],
    ),
    (signed_bundle, bundle_hash): (&Value, &str),
) -> Value {
    let mut bundles_map: serde_json::Map<String, Value> = ctrs
        .iter()
        .map(|c| {
            (
                c.manifest_hash.clone(),
                to_served_access_manifest_bundle(&c.bundle).unwrap(),
            )
        })
        .collect();
    for (mh, b) in [(mh1, doc_bundle_1), (mh2, doc_bundle_2)] {
        bundles_map.insert(mh.to_owned(), to_served_access_manifest_bundle(b).unwrap());
    }
    json!({
        "bundles": bundles_map, "omittedBundles": [],
        "policyEvidenceByOrganization": { org_id: { "organizationPayloads": [] } },
        "results": [{
            "documentId": document_id,
            "projection": {
                "documentId": document_id, "organizationId": org_id, "documentManifest": mh2,
                "documentManifestHistory": [mh1], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": ctr_mhs.iter().map(|h| json!([h])).collect::<Vec<_>>(),
                "authorizingContainerPaths": ctrs.iter().map(|c| c.proj_wire.clone()).collect::<Vec<_>>(),
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": document_id, "linkSetManifestHash": mh2,
                    "documentKeyTargetHash": target_hash, "linkedContainerManifestHashes": ctr_mhs,
                    "linkedContainerKeyEpochIds": ctrs.iter().map(|c| c.key_epoch_id.clone()).collect::<Vec<_>>(),
                    "targets": target_refs,
                },
                "contentKeyBundle": {
                    "documentId": document_id, "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
                    "linkSetManifestHash": mh2, "targetHash": target_hash,
                    "signedBundle": signed_bundle, "bundleHash": bundle_hash,
                    "predecessorBridge": Value::Null, "sealedKeyring": Value::Null,
                    "targets": wraps.iter().map(DocumentContentKeyTargetEnvelopeWire::to_json).collect::<Vec<_>>(),
                },
            },
        }],
    })
}

pub(crate) fn build_multi_ctr_doc_projection(
    host: &NativeCallbackHost,
    org_id: &str,
    container_ids: &[&str],
    document_id: &str,
    actor: &LiveActor,
) -> Value {
    let mut rng = HostRng::new(host);
    let mut sorted_ids = container_ids.to_vec();
    sorted_ids.sort_by(|a, b| compare_canonical_strings(a, b));
    let ctrs: Vec<_> = sorted_ids
        .iter()
        .map(|cid| build_container_fixture(&mut rng, org_id, cid, actor))
        .collect();
    let dek = [0x9A_u8; 32];
    let commitment = derive_document_content_key_commitment(document_id, 1, &dek).unwrap();
    let wraps: Vec<_> = sorted_ids
        .iter()
        .zip(&ctrs)
        .map(|(cid, ctr)| {
            wrap_document_dek_for_container(
                &mut rng,
                &DocumentDekWrapTarget {
                    document_id,
                    content_key_epoch: 1,
                    container_id: cid,
                    container_manifest_hash: &ctr.manifest_hash,
                    container_key_epoch_id: &ctr.key_epoch_id,
                    container_key_epoch: 1,
                    container_public_key_b64: &ctr.key_pk_b64,
                },
                &dek,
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
    let ctr_mhs: Vec<String> = ctrs.iter().map(|c| c.manifest_hash.clone()).collect();
    let mut sorted_mhs = ctr_mhs.clone();
    sorted_mhs.sort_by(|a, b| compare_canonical_strings(a, b));
    let (mh1, doc_bundle_1) = build_link_bundle(
        &mut rng,
        (org_id, document_id),
        None,
        std::slice::from_ref(&ctr_mhs[0]),
        &[sorted_ids[0]],
        (
            sorted_ids[0],
            &ctr_mhs[0],
            1,
            "00000000-0000-4000-8000-000000000033",
            "2026-04-07T00:00:00.000Z",
        ),
        actor,
    );
    let (mh2, doc_bundle_2) = build_link_bundle(
        &mut rng,
        (org_id, document_id),
        Some(&mh1),
        &sorted_mhs,
        &sorted_ids,
        (
            sorted_ids[1],
            &ctr_mhs[1],
            2,
            "00000000-0000-4000-8000-000000000034",
            "2026-04-07T00:00:01.000Z",
        ),
        actor,
    );
    let signed_bundle = sign_document_content_key_bundle(
        &mut rng,
        &json!({
            "version": 1, "documentId": document_id, "organizationId": org_id,
            "linkSetManifestHash": mh2, "openingContainerManifestHashes": sorted_mhs,
            "authorizingManifestHashes": sorted_mhs, "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id, "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:01.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    assemble_multi_ctr_projection(
        (org_id, document_id, &commitment, &target_hash),
        (&mh1, &mh2, &doc_bundle_1, &doc_bundle_2),
        (&ctrs, &ctr_mhs, &target_refs, &wraps),
        (&signed_bundle.signed_bundle, &signed_bundle.bundle_hash),
    )
}
