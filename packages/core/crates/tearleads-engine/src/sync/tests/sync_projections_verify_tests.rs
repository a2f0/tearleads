#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::parse_canonical_json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::access::{
    AccessEvent, UnsignedAccessEvent, access_event_body_hash, access_event_hash,
    access_event_signing_bytes, hash_access_manifest,
};
use tearleads_core::keying::container::grants::ContainerAccessManifestState;
use tearleads_core::keying::document::DocumentContentKeyBundle;
use tearleads_core::keying::document::access::DocumentLinkSetManifestState;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign};

use crate::sync::crypto_records::derive_document_content_key_commitment;
use crate::sync::ids::OrganizationId;
use crate::sync::proj::projections_bundle_parse::parse_document_content_key_bundle_wire;
use crate::sync::projections_verify::verify_signed_document_content_key_bundle;
use crate::sync::{artifact_from_json, hex_lower};

#[derive(Clone, Copy)]
pub(crate) struct FixtureSigner<'a> {
    pub(crate) user_id: &'a str,
    pub(crate) pub_key: &'a [u8],
    pub(crate) priv_key: &'a [u8],
}

impl<'a> FixtureSigner<'a> {
    pub(crate) const fn new(user_id: &'a str, pub_key: &'a [u8], priv_key: &'a [u8]) -> Self {
        Self {
            user_id,
            pub_key,
            priv_key,
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct AccessEventTarget<'a> {
    pub(crate) object_kind: &'a str,
    pub(crate) object_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) event_type: &'a str,
}

pub(crate) fn sign_access_event_fixture(
    target: AccessEventTarget<'_>,
    previous_manifest_hash: Option<&str>,
    dependency_manifest_hashes: &[&str],
    body: &Value,
    signer: FixtureSigner<'_>,
) -> (Value, String) {
    let body_text = serde_json::to_string(body).unwrap();
    let body_canon = parse_canonical_json(&body_text).unwrap();
    let body_hash = hex_lower(&access_event_body_hash(&body_canon));
    let mut deps: Vec<&str> = dependency_manifest_hashes.to_vec();
    deps.sort_unstable();
    let mut unsigned = json!({
        "version": 1,
        "eventId": format!("ev-{}-{}", target.object_id, target.event_type),
        "objectKind": target.object_kind,
        "objectId": target.object_id,
        "organizationId": target.organization_id,
        "eventType": target.event_type,
        "previousManifestHash": previous_manifest_hash,
        "bodyHash": body_hash,
        "dependencyManifestHashes": deps,
        "signerUserId": signer.user_id,
        "signerDeviceId": "device-1",
        "signerKeyFingerprint": hex_lower(&sha256_bytes(signer.pub_key)),
        "signedAt": "2026-04-01T00:00:00.000Z",
    });
    let u_art = artifact_from_json(&unsigned).unwrap();
    let signing_bytes = read_artifact(Some(&u_art), "unsigned", |v| {
        let ev = UnsignedAccessEvent::normalize(v)?;
        access_event_signing_bytes(&ev)
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&signing_bytes, signer.priv_key, &[0x44_u8; 32], &[], false).unwrap();
    unsigned.as_object_mut().unwrap().insert(
        "signature".to_owned(),
        Value::String(encode_canonical_base64(&sig)),
    );
    let s_art = artifact_from_json(&unsigned).unwrap();
    let ev_hash = hex_lower(
        &read_artifact(Some(&s_art), "signed", |v| {
            let ev = AccessEvent::normalize(v)?;
            access_event_hash(&ev)
        })
        .unwrap()
        .unwrap(),
    );
    (unsigned, ev_hash)
}

fn build_manifest_bundle(
    (object_kind, object_id, org_id): (&str, &str, &str),
    (event, body, event_hash): (Value, Value, String),
    (structural_hash, grant_root, key_target_hash): (String, String, String),
    user_heads: &[Value],
    manifest_hash: &str,
    state: &Value,
) -> Value {
    let manifest_val = json!({
        "version": 1,
        "objectKind": object_kind,
        "objectId": object_id,
        "organizationId": org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
        "structuralHash": structural_hash,
        "grantRoot": grant_root,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": user_heads,
        "keyTargetHash": key_target_hash,
    });
    json!({
        "event": { "event": event, "body": body },
        "manifest": manifest_val,
        "manifestHash": manifest_hash,
        "state": state,
    })
}

pub(crate) fn build_signed_root_container_bundle(
    container_id: &str,
    org_id: &str,
    direct_grants: &Value,
    signer_user_id: &str,
    signer_pub: &[u8],
    signer_priv: &[u8],
) -> Value {
    let kek_pk = encode_canonical_base64(&[0x55_u8; 1568]);
    let kek_epoch_id = "kek-epoch-1";
    let user_heads: Vec<Value> = direct_grants
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|g| g.get("subjectType").and_then(Value::as_str) == Some("user"))
                .filter_map(|g| g.get("subjectId").and_then(Value::as_str))
                .map(|uid| {
                    json!({
                        "userId": uid,
                        "userDeviceStateHash": hex_lower(&sha256_bytes(format!("{uid}:dev").as_bytes())),
                        "userKeyEpoch": 1,
                        "keyFingerprint": hex_lower(&sha256_bytes(format!("{uid}:key").as_bytes())),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let body = json!({
        "eventType": "container.create",
        "metadataDocumentId": format!("meta-{container_id}"),
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "systemSlot": Value::Null,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": user_heads,
        "containerKeyEpochId": kek_epoch_id,
        "containerKeyPublicKey": kek_pk,
    });
    let (event, event_hash) = sign_access_event_fixture(
        AccessEventTarget {
            object_kind: "container",
            object_id: container_id,
            organization_id: org_id,
            event_type: "container.create",
        },
        None,
        &[],
        &body,
        FixtureSigner::new(signer_user_id, signer_pub, signer_priv),
    );
    let mut state = body.clone();
    let obj = state.as_object_mut().unwrap();
    obj.remove("eventType");
    obj.extend([
        ("version".to_owned(), json!(1)),
        ("containerId".to_owned(), json!(container_id)),
        ("organizationId".to_owned(), json!(org_id)),
        ("epoch".to_owned(), json!(1)),
        ("previousManifestHash".to_owned(), Value::Null),
        ("eventHash".to_owned(), json!(event_hash)),
    ]);
    let st_art = artifact_from_json(&state).unwrap();
    let (hashes, manifest_hash) = read_artifact(Some(&st_art), "state", |v| {
        let derived = ContainerAccessManifestState::normalize(v)?.derive()?;
        let manifest_hash =
            hex_lower(&hash_access_manifest(derived.manifest(), None)?.manifest_hash);
        Ok::<_, tearleads_core::keying::KeyingRefusal>((
            (
                derived.structural_hash,
                derived.grant_root,
                derived.key_target_hash,
            ),
            manifest_hash,
        ))
    })
    .unwrap()
    .unwrap();
    build_manifest_bundle(
        ("container", container_id, org_id),
        (event, body, event_hash),
        hashes,
        &user_heads,
        &manifest_hash,
        &state,
    )
}

pub(crate) fn build_signed_doc_link_bundle(
    doc_id: &str,
    org_id: &str,
    container_id: &str,
    container_manifest_hash: &str,
    signer: FixtureSigner<'_>,
) -> Value {
    let body = json!({
        "eventType": "document.link",
        "containerId": container_id,
        "containerManifestHash": container_manifest_hash,
        "blobRewraps": [],
    });
    let (event, event_hash) = sign_access_event_fixture(
        AccessEventTarget {
            object_kind: "document",
            object_id: doc_id,
            organization_id: org_id,
            event_type: "document.link",
        },
        None,
        &[container_manifest_hash],
        &body,
        signer,
    );
    let state = json!({
        "version": 1,
        "documentId": doc_id,
        "organizationId": org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
        "linkedContainerIds": [container_id],
    });
    let st_art = artifact_from_json(&state).unwrap();
    let (hashes, manifest_hash) = read_artifact(Some(&st_art), "docState", |v| {
        let derived = DocumentLinkSetManifestState::normalize(v)?.derive()?;
        let manifest_hash =
            hex_lower(&hash_access_manifest(derived.manifest(), None)?.manifest_hash);
        Ok::<_, tearleads_core::keying::KeyingRefusal>((
            (
                derived.structural_hash,
                derived.grant_root,
                derived.key_target_hash,
            ),
            manifest_hash,
        ))
    })
    .unwrap()
    .unwrap();
    build_manifest_bundle(
        ("document", doc_id, org_id),
        (event, body, event_hash),
        hashes,
        &[],
        &manifest_hash,
        &state,
    )
}

#[test]
fn real_ml_dsa_87_document_content_key_bundle_verification_rejects_bad_signatures() {
    let (admin_pub, admin_priv) = ml_dsa87_keygen(&[0x24_u8; 32]).unwrap();
    let (other_pub, _) = ml_dsa87_keygen(&[0x25_u8; 32]).unwrap();
    let ctr_hash = "1".repeat(64);
    let doc_hash = "2".repeat(64);
    let dek = [0x99_u8; 32];
    let commitment = derive_document_content_key_commitment("doc-v1", 1, &dek).unwrap();

    let mut unsigned_ckb = json!({
        "version": 1, "documentId": "doc-v1", "organizationId": "org-v1",
        "linkSetManifestHash": doc_hash,
        "openingContainerManifestHashes": [ctr_hash],
        "authorizingManifestHashes": [ctr_hash],
        "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
        "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
        "signerUserId": "admin-1", "signerDeviceId": "device-1",
        "signerKeyFingerprint": hex_lower(&sha256_bytes(&admin_pub)),
        "signedAt": "2026-04-01T00:00:00.000Z",
    });
    let u_art = artifact_from_json(&unsigned_ckb).unwrap();
    let frame = read_artifact(Some(&u_art), "ckb", |v| {
        DocumentContentKeyBundle::normalize_unsigned(v)?.signing_bytes()
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&frame, &admin_priv, &[0x55_u8; 32], &[], false).unwrap();
    unsigned_ckb.as_object_mut().unwrap().insert(
        "signature".to_owned(),
        Value::String(encode_canonical_base64(&sig)),
    );
    let ckb_resp = json!({
        "documentId": "doc-v1", "contentKeyEpoch": 1,
        "contentKeyCommitment": commitment,
        "linkSetManifestHash": doc_hash,
        "signedBundle": unsigned_ckb,
    });
    let ckb_wire = parse_document_content_key_bundle_wire(&ckb_resp).unwrap();
    assert!(
        verify_signed_document_content_key_bundle(
            &ckb_wire,
            &other_pub,
            OrganizationId::new("org-v1"),
            false,
        )
        .is_err()
    );
    let verified_ckb = verify_signed_document_content_key_bundle(
        &ckb_wire,
        &admin_pub,
        OrganizationId::new("org-v1"),
        false,
    )
    .unwrap();
    assert_eq!(verified_ckb.content_key_epoch, 1);
    assert_eq!(verified_ckb.content_key_commitment, commitment);
}
