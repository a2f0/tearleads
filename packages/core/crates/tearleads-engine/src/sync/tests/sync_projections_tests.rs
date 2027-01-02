#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::envelope::content_key::wrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use super::sync_projections_verify_tests::build_signed_root_container_bundle;
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use crate::sync::crypto_records::derive_document_content_key_commitment;
use crate::sync::ids::{ContainerId, DocumentId};
use crate::sync::mutations::{ParentContainerWrapTarget, build_container_parent_wrap};
use crate::sync::projections::{
    ContainerKekRecoveryInput, DocumentDekRecoveryInput, fetch_container_kek_log,
    fetch_document_dek_log, parse_container_kek_log_epochs, parse_document_dek_log_epochs,
    query_container_writer_projections, recover_container_kek_epochs, recover_document_dek_epochs,
};
use crate::sync::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
    compute_container_kek_level_digest, decode_container_writer_projections_batch,
    to_served_access_manifest_bundle,
};
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{FixedClock, TestRng};

// Live TypeScript KAT digests captured from `@tearleads/crypto` and `@tearleads/validators`.
const TS_CONTAINER_BUNDLE_DIGEST: &str =
    "78e5a91757d300e3d994e86d4b9d388747846c408eade8e1fee4ba4268032cf0";
const TS_KEK_LEVEL_DIGEST_WITH_OR_EMPTY_HISTORY: &str =
    "dc8fc0107820e80a96c9b07496fbb53109d98e60d8d569d7eb26e4c43e867683";
const TS_KEK_LEVEL_DIGEST_NO_HISTORY: &str =
    "a86fd663b64205a762fdc0c17701831d154ee0eb0208307cdc60d6746a2a55c0";

// Existing TS KAT predecessor bridge fixtures from Stage 3C-1.
const TS_KEK_EPOCH_ID_1: &str = "tearleads.container-kek.v2.sha256:bcf9a8460c9567185ed0690f9884235d192c06f83436143c719932ac3327af04";
const TS_KEK_EPOCH_ID_2: &str = "tearleads.container-kek.v2.sha256:a03fb67604f91350d05d6a34ac6f46317744c31f83bc70a44deba28a53dc5096";

#[test]
fn served_bundle_completion_and_citation_digests_match_typescript_kats() {
    let full = json!({
        "event": {
            "event": {
                "version": 1, "objectKind": "container", "objectId": "container-kat-1",
                "organizationId": "org-kat-1", "eventType": "container.create",
                "previousManifestHash": Value::Null, "bodyHash": "a".repeat(64),
                "dependencyManifestHashes": [], "signerUserId": "user-1",
                "signerDeviceId": "dev-1", "signerKeyFingerprint": "b".repeat(64),
                "signedAt": "2026-04-01T00:00:00.000Z", "signature": "AA==",
            },
            "body": {
                "eventType": "container.create", "metadataDocumentId": "meta-doc-1",
                "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
                "systemSlot": Value::Null, "directGrants": [],
                "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [],
                "containerKeyEpochId": "kek-epoch-1", "containerKeyPublicKey": "pk-base64",
            },
        },
        "manifest": {
            "version": 1, "objectKind": "container", "objectId": "container-kat-1",
            "organizationId": "org-kat-1", "epoch": 1, "previousManifestHash": Value::Null,
            "eventHash": "c".repeat(64), "stateHash": "d".repeat(64),
        },
        "manifestHash": "e".repeat(64),
        "state": {
            "version": 1, "containerId": "container-kat-1", "organizationId": "org-kat-1",
            "epoch": 1, "previousManifestHash": Value::Null, "eventHash": "c".repeat(64),
            "metadataDocumentId": "meta-doc-1", "parentContainerId": Value::Null,
            "parentManifestHash": Value::Null, "systemSlot": Value::Null,
            "directGrants": [], "referencedPrincipalHeads": [],
            "referencedUserDeviceHeads": [], "containerKeyEpochId": "kek-epoch-1",
            "containerKeyPublicKey": "pk-base64",
        },
    });
    let served = to_served_access_manifest_bundle(&full).unwrap();
    assert!(served["state"].get("containerId").is_none());
    assert!(served["state"].get("containerKeyEpochId").is_none());
    let completed = complete_served_access_manifest_bundle(&served).unwrap();
    assert_eq!(completed, full);
    assert_eq!(
        compute_access_manifest_bundle_digest(&served).unwrap(),
        TS_CONTAINER_BUNDLE_DIGEST
    );

    let level_with_hist = json!({
        "containerId": "container-kat-1", "containerKeyEpochId": "kek-epoch-1",
        "containerManifestHistory": ["1".repeat(64), "2".repeat(64)],
        "epoch": 1, "wrappedKey": "AQID",
    });
    let level_empty_hist = json!({
        "containerId": "container-kat-1", "containerKeyEpochId": "kek-epoch-1",
        "containerManifestHistory": [], "epoch": 1, "wrappedKey": "AQID",
    });
    let level_no_hist = json!({
        "containerId": "container-kat-1", "containerKeyEpochId": "kek-epoch-1",
        "epoch": 1, "wrappedKey": "AQID",
    });
    assert_eq!(
        compute_container_kek_level_digest(&level_with_hist).unwrap(),
        TS_KEK_LEVEL_DIGEST_WITH_OR_EMPTY_HISTORY
    );
    assert_eq!(
        compute_container_kek_level_digest(&level_empty_hist).unwrap(),
        TS_KEK_LEVEL_DIGEST_WITH_OR_EMPTY_HISTORY
    );
    assert_eq!(
        compute_container_kek_level_digest(&level_no_hist).unwrap(),
        TS_KEK_LEVEL_DIGEST_NO_HISTORY
    );
}

/// Paths name a state by its key in the answer, so that has to be its hash.
#[test]
fn a_state_under_another_hash_is_refused() {
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let grants = json!([{ "subjectType": "user", "subjectId": "admin-1", "accessLevel": "admin" }]);
    let full =
        build_signed_root_container_bundle("ctr-1", "org-1", &grants, "admin-1", &pub_k, &priv_k);
    let served = to_served_access_manifest_bundle(&full).unwrap();
    let decode = |key: &str| {
        let response = json!({
            "bundles": { key: served },
            "omittedBundles": [],
            "policyEvidenceByOrganization": { "org-1": { "organizationPayloads": [] } },
            "results": [{
                "containerId": "ctr-1",
                "projection": {
                    "containerId": "ctr-1", "organizationId": "org-1", "path": [key],
                    "containerKeks": [{
                        "containerId": "ctr-1", "containerKeyEpochId": "kek-1",
                        "containerManifestHistory": [key], "epoch": 1,
                    }],
                },
            }],
        });
        let held = HeldProjectionCitations::default();
        decode_container_writer_projections_batch(&response, &["ctr-1".to_owned()], &held).map(drop)
    };
    decode(full["manifestHash"].as_str().unwrap()).unwrap();
    let refused = decode(&"f".repeat(64)).unwrap_err().to_string();
    assert!(
        refused.contains("disagrees with bundles map key"),
        "{refused}"
    );
}

#[test]
fn citation_decode_refuses_unheld_omissions_and_query_retries_without_citations() {
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let full = build_signed_root_container_bundle(
        "ctr-1",
        "org-1",
        &json!([{ "subjectType": "user", "subjectId": "admin-1", "accessLevel": "admin" }]),
        "admin-1",
        &pub_k,
        &priv_k,
    );
    let served = to_served_access_manifest_bundle(&full).unwrap();
    let mhash = full["manifestHash"].as_str().unwrap().to_owned();
    let kek_level = json!({
        "containerId": "ctr-1", "containerKeyEpochId": "kek-1",
        "containerManifestHistory": [], "epoch": 1,
    });

    let mut held = HeldProjectionCitations::default();
    held.insert_served_bundle(served.clone());
    let unrelated = build_signed_root_container_bundle(
        "ctr-unrelated",
        "org-1",
        &json!([{ "subjectType": "user", "subjectId": "admin-1", "accessLevel": "admin" }]),
        "admin-1",
        &pub_k,
        &priv_k,
    );
    let unrelated_hash = unrelated["manifestHash"].as_str().unwrap().to_owned();
    held.insert_served_bundle(to_served_access_manifest_bundle(&unrelated).unwrap());
    let kdigest = held.insert_kek_level(kek_level.clone()).unwrap();

    let cited_response = json!({
        "bundles": {},
        "omittedBundles": [mhash],
        "policyEvidenceByOrganization": {
            "org-1": {
                "organizationPayloads": [{
                    "reference": { "stateHash": "1".repeat(64) },
                    "payload": Value::Null,
                }],
            },
        },
        "results": [{
            "containerId": "ctr-1",
            "projection": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "path": [mhash],
                "containerKeks": [{ "levelDigest": kdigest, "containerManifestHistory": [mhash] }],
            },
        }],
    });
    let expected_ctr = vec!["ctr-1".to_owned()];
    let err = decode_container_writer_projections_batch(&cited_response, &expected_ctr, &held)
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));
    assert_cited_level_has_no_other_fields(&cited_response, &held);

    let full_response = json!({
        "bundles": { &mhash: served },
        "omittedBundles": [],
        "policyEvidenceByOrganization": { "org-1": { "organizationPayloads": [] } },
        "results": [{
            "containerId": "ctr-1",
            "projection": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "path": [mhash],
                "containerKeks": [{
                    "containerId": "ctr-1", "containerKeyEpochId": "kek-1",
                    "containerManifestHistory": [mhash], "epoch": 1,
                }],
            },
        }],
    });
    // Batch decoder MUST refuse both unexpected containerIds and omitted requested IDs!
    assert_projection_batch_id_guards(&full_response, &held);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &cited_response),
        json_resp(200, &full_response),
    ]);
    let clock = FixedClock(1_765_000_000_000);
    let mut client = authed_client(&mut http, &clock);
    let ids = vec!["ctr-1".to_owned()];
    let mut db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    let batch = query_container_writer_projections(&mut db, &mut client, &ids, &mut held).unwrap();
    assert_eq!(http.seen.len(), 2, "must automatically retry un-cited once");
    assert!(
        !held.bundles.contains_key(&mhash) && !held.kek_levels.contains_key(&kdigest),
        "cited stale entries must be selectively evicted"
    );
    assert!(
        held.bundles.contains_key(&unrelated_hash),
        "unrelated held citations must remain cached across selective eviction"
    );
    assert_eq!(batch.results.len(), 1);
    assert!(matches!(
        &batch.results[0],
        DecodedContainerProjectionItem::Projection { container_id, .. } if container_id == "ctr-1"
    ));
}

fn assert_projection_batch_id_guards(full_response: &Value, held: &HeldProjectionCitations) {
    assert!(matches!(
        decode_container_writer_projections_batch(full_response, &["ctr-other".to_owned()], held),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        decode_container_writer_projections_batch(
            full_response,
            &["ctr-1".to_owned(), "ctr-missing".to_owned()],
            held,
        ),
        Err(SyncError::Protocol(_))
    ));
    let mut twice = full_response.clone();
    let results = twice["results"].as_array_mut().unwrap();
    results.push(results[0].clone());
    let err = decode_container_writer_projections_batch(&twice, &["ctr-1".to_owned()], held);
    let err = err.unwrap_err().to_string();
    assert!(err.contains("duplicate containerId"), "{err}");
}

/// A level that the server cites comes from this device, so the server must not
/// add to it.
fn assert_cited_level_has_no_other_fields(cited: &Value, held: &HeldProjectionCitations) {
    let decode = |resp: &Value| {
        let ids = ["ctr-1".to_owned()];
        decode_container_writer_projections_batch(resp, &ids, held).map_err(|err| err.to_string())
    };
    let mut cited = cited.clone();
    cited["policyEvidenceByOrganization"]["org-1"]["organizationPayloads"] = json!([]);
    decode(&cited).unwrap();
    cited["results"][0]["projection"]["containerKeks"][0]["containerKeyEpochId"] = json!("other");
    let err = decode(&cited).unwrap_err();
    assert!(err.contains("must contain only levelDigest"), "{err}");
}

#[test]
fn container_kek_log_recovers_via_bridge_and_wrap_backstop() {
    let mut rng = TestRng(7);
    let clock = FixedClock(1_765_000_000_000);

    // Epoch 3 current; epoch 2 recovered via parent wrap backstop;
    // epoch 1 recovered from epoch 2 via real TS KAT predecessor bridge.
    let k1 = [0x33_u8; 32];
    let k2 = [0x44_u8; 32];
    let k3 = [0x55_u8; 32];
    let eid3 = compute_container_kek_material_id("ctr-kat-1", 3, &k3).unwrap();
    let parent_kek = [0x10_u8; 32];
    let parent_eid = compute_container_kek_material_id("ctr-parent", 1, &parent_kek).unwrap();
    // The wrap as this engine sends it, so that the log is read by the names it
    // is written with.
    let parent_pair = derive_container_kek_wrapping_key_pair("ctr-parent", &parent_kek).unwrap();
    let parent = ParentContainerWrapTarget {
        container_id: "ctr-parent",
        key_epoch_id: &parent_eid,
        key_epoch_hash: "parent-epoch-hash",
        public_key_b64: &encode_canonical_base64(&parent_pair.public_key),
    };
    let (parent_wrap, _) =
        build_container_parent_wrap(&mut rng, TS_KEK_EPOCH_ID_2, "manifest-hash", &parent, &k2)
            .unwrap();

    let kek_log_resp = json!({
        "containerId": "ctr-kat-1",
        "epochs": [
            { "containerKeyEpoch": 1, "containerKeyEpochId": TS_KEK_EPOCH_ID_1 },
            {
                "containerKeyEpoch": 2,
                "containerKeyEpochId": TS_KEK_EPOCH_ID_2,
                "parentContainerKeyEpochId": parent_eid,
                "wraps": [parent_wrap],
                "bridge": {
                    "predecessorContainerKeyEpochId": TS_KEK_EPOCH_ID_1,
                    "iv": "ZIVLtujIFitIO6t+",
                    "wrappedKey": "42Xbah0iX4ivjrKECa9N7T80YENMcTMpuxNnzmXV6NRp/i7vE1qk01T3dO4BxgN3",
                },
            },
            { "containerKeyEpoch": 3, "containerKeyEpochId": eid3 },
        ],
        "hasMore": false,
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &kek_log_resp)]);
    let mut client = authed_client(&mut http, &clock);
    let mut db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    let kek_epochs =
        fetch_container_kek_log(&mut db, &mut client, "ctr-kat-1", None, Some(3)).unwrap();
    let mut parent_map = tearleads_core::canonical::StringMap::new();
    let _ = parent_map.insert(
        parent_eid,
        ("ctr-parent".to_owned(), Zeroizing::new(parent_kek)),
    );
    let parsed_kek_epochs = parse_container_kek_log_epochs(&kek_epochs).unwrap();
    let container_keks = recover_kek_ep3(&eid3, &k3, &parsed_kek_epochs, &parent_map).unwrap();
    assert_eq!(container_keks.get(&1).unwrap().as_slice(), &k1);
    assert_eq!(container_keks.get(&2).unwrap().as_slice(), &k2);
    assert_eq!(container_keks.get(&3).unwrap().as_slice(), &k3);

    // Bridge predecessorContainerKeyEpochId disagreeing with epoch 1 log entry MUST fail!
    let mut forged_kek_epochs = parsed_kek_epochs;
    forged_kek_epochs[0].container_key_epoch_id = Some("0".repeat(64));
    assert!(matches!(
        recover_kek_ep3(&eid3, &k3, &forged_kek_epochs, &parent_map),
        Err(SyncError::Crypto(_))
    ));
}

#[test]
fn document_dek_log_recovers_via_container_kek_wrap_backstop() {
    let mut rng = TestRng(8);
    let clock = FixedClock(1_765_000_000_000);
    let k3 = [0x55_u8; 32];
    let eid3 = compute_container_kek_material_id("ctr-kat-1", 3, &k3).unwrap();

    // Epoch 2 current; bridge severed; epoch 1 recovered via container KEK wrap backstop.
    let d1 = [0xa1_u8; 32];
    let d2 = [0xa2_u8; 32];
    let c1 = derive_document_content_key_commitment("doc-1", 1, &d1).unwrap();
    let c2 = derive_document_content_key_commitment("doc-1", 2, &d2).unwrap();
    let child_kp = derive_container_kek_wrapping_key_pair("ctr-kat-1", &k3).unwrap();
    let child_pk_fp = hex_lower(&sha256_bytes(&child_kp.public_key));
    let mut wrap_seed = [0_u8; 32];
    rng.fill_bytes(&mut wrap_seed).unwrap();
    let dek_aad = serde_json::to_vec(&json!({
        "domain": "tearleads.content-key-kem-wrap.aad",
        "payload": {
            "containerId": "ctr-kat-1",
            "containerKeyEpochId": eid3,
            "containerKeyPublicKeyFingerprint": child_pk_fp,
            "contentKeyEpoch": 1,
            "objectId": "doc-1",
            "suite": "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek",
            "version": 1,
        },
    }))
    .unwrap();
    let decoy_dek = [0xee_u8; 32];
    let decoy_wrap =
        wrap_content_key(&child_kp.public_key, &wrap_seed, &decoy_dek, &dek_aad).unwrap();
    let dek_wrap = wrap_content_key(&child_kp.public_key, &wrap_seed, &d1, &dek_aad).unwrap();
    let dek_log_resp = json!({
        "documentId": "doc-1",
        "epochs": [
            {
                "contentKeyEpoch": 1,
                "contentKeyCommitment": c1,
                "targets": [
                    {
                        "containerId": "ctr-kat-1",
                        "containerKeyEpochId": eid3,
                        "wrappedKey": encode_canonical_base64(&decoy_wrap.wrapped_key),
                        "wrappingMetadata": { "kemCipherText": encode_canonical_base64(&decoy_wrap.kem_ciphertext) },
                    },
                    {
                        "containerId": "ctr-kat-1",
                        "containerKeyEpochId": eid3,
                        "wrappedKey": encode_canonical_base64(&dek_wrap.wrapped_key),
                        "wrappingMetadata": { "kemCipherText": encode_canonical_base64(&dek_wrap.kem_ciphertext) },
                    },
                ],
            },
            { "contentKeyEpoch": 2, "contentKeyCommitment": c2 },
        ],
        "hasMore": false,
    });
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &dek_log_resp)]);
    let mut client2 = authed_client(&mut http2, &clock);
    let mut db2 = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    let dek_epochs =
        fetch_document_dek_log(&mut db2, &mut client2, "doc-1", None, Some(2)).unwrap();
    let mut ctr_keks = StringMap::new();
    ctr_keks.insert(eid3.clone(), Zeroizing::new(k3));
    let parsed_dek_epochs = parse_document_dek_log_epochs(&dek_epochs).unwrap();
    let doc_deks = recover_dek_ep2(&d2, &c2, &parsed_dek_epochs, &ctr_keks).unwrap();
    assert_eq!(doc_deks.by_epoch.get(&1).unwrap().as_slice(), &d1);
    assert_eq!(doc_deks.by_epoch.get(&2).unwrap().as_slice(), &d2);

    // Bridge predecessorCommitment disagreeing with epoch 1 log entry MUST fail!
    let mismatched_bridge_epochs = parse_document_dek_log_epochs(&[
        json!({ "contentKeyEpoch": 1, "contentKeyCommitment": "0".repeat(64) }),
        json!({
            "contentKeyEpoch": 2,
            "contentKeyCommitment": c2,
            "predecessorBridge": {
                "predecessorCommitment": c1,
                "iv": "AAAAAAAAAAAAAAAA",
                "wrappedKey": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            },
        }),
    ])
    .unwrap();
    assert!(matches!(
        recover_dek_ep2(&d2, &c2, &mismatched_bridge_epochs, &ctr_keks),
        Err(SyncError::Crypto(_))
    ));
}

fn recover_kek_ep3(
    eid3: &str,
    k3: &[u8; 32],
    epochs: &[crate::sync::proj::projections_logs_parse::ContainerKekLogEpochWire],
    parents: &StringMap<(String, Zeroizing<[u8; 32]>)>,
) -> Result<crate::sync::device_chain::EpochSecretMap, SyncError> {
    let input = ContainerKekRecoveryInput {
        container_id: ContainerId::new("ctr-kat-1"),
        current_epoch: 3,
        current_epoch_id: eid3,
        current_kek: k3,
        current_keyring: None,
        log_epochs: epochs,
        parent_keks_by_epoch_id: parents,
    };
    assert!(format!("{input:?}").contains("[REDACTED]"));
    recover_container_kek_epochs(&PureRustBulkCrypto, &input)
}

fn recover_dek_ep2(
    d2: &[u8; 32],
    c2: &str,
    epochs: &[crate::sync::proj::projections_logs_parse::DocumentDekLogEpochWire],
    ctr_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> Result<crate::sync::projections::RecoveredDocumentDeks, SyncError> {
    let input = DocumentDekRecoveryInput {
        document_id: DocumentId::new("doc-1"),
        current_epoch: 2,
        current_dek: d2,
        current_commitment: c2,
        current_keyring: None,
        log_epochs: epochs,
        container_keks_by_epoch_id: ctr_keks,
    };
    assert!(format!("{input:?}").contains("[REDACTED]"));
    recover_document_dek_epochs(&PureRustBulkCrypto, &input)
}

#[test]
fn current_epoch_log_mismatch_refuses_kek_and_dek_recovery() {
    let k3 = [0x33_u8; 32];
    let eid3 = compute_container_kek_material_id("ctr-kat-1", 3, &k3).unwrap();
    let d2 = [0x52_u8; 32];
    let c2 = derive_document_content_key_commitment("doc-1", 2, &d2).unwrap();

    let bad_cur_kek_log = parse_container_kek_log_epochs(&[json!({
        "containerKeyEpoch": 3,
        "containerKeyEpochId": "f".repeat(64),
    })])
    .unwrap();
    assert!(matches!(
        recover_kek_ep3(&eid3, &k3, &bad_cur_kek_log, &StringMap::new()),
        Err(SyncError::Crypto(_))
    ));
    let bad_doc_log = parse_document_dek_log_epochs(&[json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "f".repeat(64),
    })])
    .unwrap();
    assert!(matches!(
        recover_dek_ep2(&d2, &c2, &bad_doc_log, &StringMap::new()),
        Err(SyncError::Crypto(_))
    ));
}
