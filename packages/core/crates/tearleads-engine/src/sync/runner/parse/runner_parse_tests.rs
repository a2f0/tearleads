use serde_json::{Value, json};

use super::authz_parse::{
    HistoricalContentKeyBundlesRef, VerifiedPathProjectionRef, canonicalize_target_refs,
};
use super::doc_parse::{
    extract_adopted_manifest_meta, extract_doc_projection_path_container_ids,
    parse_linked_container_ids, parse_purge_plan_inputs, pull_frontier_expectations,
    read_bundle_epoch,
};
use super::keys_parse::{
    parse_bundle_sealed_keyring, parse_container_kek_levels, parse_container_path_checkpoints,
    parse_container_projection_leaf_meta,
};
use super::policy_parse::{
    parse_current_member_envelopes, parse_ordered_policy_signers, parse_verified_group_policy_ref,
};
use super::trust_parse::{
    collect_projection_group_refs, container_projection_org_id, for_each_projection_signer,
    projection_org_id,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::trust::parse::principal_policy_parse::{
    PolicyBundleWire, VerifiedPolicyBundleRef,
};
use crate::sync::trust::parse::served_org_parse::ServedProjectionRef;

fn target_ids(entries: &[Value]) -> Vec<&str> {
    entries
        .iter()
        .filter_map(|e| e.get("containerId").and_then(Value::as_str))
        .collect()
}

#[test]
fn doc_parse_extracts_frontier_epoch_links_paths_and_purge_inputs() {
    let proj = json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": "mh-2",
            "state": {
                "organizationId": "org-1",
                "epoch": 2,
                "linkedContainerIds": ["ctr-leaf"]
            }
        },
        "documentManifestHistory": [
            { "manifestHash": "mh-1", "state": { "epoch": 1 } }
        ],
        "contentKeyBundle": {
            "contentKeyEpoch": 3,
            "linkSetManifestHash": "mh-1",
            "targetHash": "th-1",
            "targets": [{ "containerId": "ctr-b" }, { "containerId": "ctr-a" }]
        },
        "authorizingContainerPaths": [
            {
                "containerId": "ctr-leaf",
                "path": [
                    { "manifestHash": "cmh-root", "state": { "containerId": "ctr-root" } },
                    { "manifestHash": "cmh-leaf", "state": { "containerId": "ctr-leaf" } }
                ]
            }
        ],
        "linkedContainerPublicPaths": [
            {
                "containerId": "ctr-pub",
                "path": [
                    { "manifestHash": "cmh-pub", "state": { "containerId": "ctr-pub" } }
                ]
            }
        ]
    });
    let head = VerifiedDocumentHeadRef::from_verified(&proj);
    assert_eq!(
        pull_frontier_expectations(head).expect("historical linkSet matches"),
        ("mh-1".to_owned(), "th-1".to_owned())
    );
    assert_eq!(read_bundle_epoch(head).expect("valid epoch"), 3);
    assert_eq!(parse_linked_container_ids(head), vec!["ctr-leaf"]);
    assert_eq!(
        extract_adopted_manifest_meta(head, "fallback"),
        (vec!["ctr-leaf".to_owned()], 2, Some("mh-2".to_owned()))
    );

    let path_ids = extract_doc_projection_path_container_ids(head);
    assert!(path_ids.contains("ctr-root"));
    assert!(path_ids.contains("ctr-leaf"));
    assert!(path_ids.contains("ctr-pub"));

    let purge = parse_purge_plan_inputs(head).expect("valid single-linked purge plan");
    assert_eq!(purge.organization_id, "org-1");
    assert_eq!(purge.container_id, "ctr-leaf");
    assert_eq!(purge.document_manifest_hash, "mh-2");
    assert_eq!(purge.authorizing_hashes, vec!["cmh-root", "cmh-leaf"]);

    let mut bad_proj = proj.clone();
    bad_proj["contentKeyBundle"]["linkSetManifestHash"] = json!("mh-unverified");
    assert!(
        pull_frontier_expectations(VerifiedDocumentHeadRef::from_verified(&bad_proj))
            .expect_err("unverified linkSetManifestHash must fail")
            .to_string()
            .contains("missing from verified document manifest history")
    );
}

#[test]
fn authz_parse_indexes_bundles_orders_fallbacks_and_sorts_targets() {
    let proj = json!({
        "contentKeyBundle": {
            "contentKeyEpoch": 2,
            "targets": [{ "containerId": "ctr-cur-2" }]
        },
        "documentKekTargets": {
            "targets": [{ "containerId": "ctr-kek-fallback" }]
        }
    });
    let historical = vec![
        json!({
            "contentKeyEpoch": 1,
            "targets": [
                { "containerId": "ctr-b", "containerManifestHash": "mb", "extra": "drop" },
                { "containerId": "ctr-a", "containerManifestHash": "ma", "extra": 99 }
            ]
        }),
        json!({
            "contentKeyEpoch": 2,
            "targets": [{ "containerId": "ctr-hist-2-override" }]
        }),
    ];
    let head = VerifiedDocumentHeadRef::from_verified(&proj);
    let indexed = HistoricalContentKeyBundlesRef::from_slice(&historical).index_by_epoch(head);

    // Requesting epoch 1: exact epoch-1 historical -> current contentKeyBundle ->
    // documentKekTargets -> remaining indexed epochs (with epoch 2 overridden by history).
    let ep1 = indexed.candidate_targets_for(head, 1);
    assert_eq!(ep1.len(), 4);
    assert_eq!(target_ids(ep1[0]), vec!["ctr-b", "ctr-a"]);
    assert_eq!(target_ids(ep1[1]), vec!["ctr-cur-2"]);
    assert_eq!(target_ids(ep1[2]), vec!["ctr-kek-fallback"]);
    assert_eq!(target_ids(ep1[3]), vec!["ctr-hist-2-override"]);

    // Requesting epoch 2: historical same-epoch override precedes current contentKeyBundle.
    let ep2 = indexed.candidate_targets_for(head, 2);
    assert_eq!(ep2.len(), 4);
    assert_eq!(target_ids(ep2[0]), vec!["ctr-hist-2-override"]);
    assert_eq!(target_ids(ep2[1]), vec!["ctr-cur-2"]);
    assert_eq!(target_ids(ep2[2]), vec!["ctr-kek-fallback"]);
    assert_eq!(target_ids(ep2[3]), vec!["ctr-b", "ctr-a"]);

    // Out-of-order targets canonicalize strictly by containerId and strip extra fields.
    let canon = canonicalize_target_refs(ep1[0]);
    assert_eq!(target_ids(&canon), vec!["ctr-a", "ctr-b"]);
    assert!(canon.iter().all(|entry| entry.get("extra").is_none()));

    assert!(
        VerifiedPathProjectionRef::from_verified(&json!({}))
            .extract_container_path_json()
            .expect_err("empty projection lacks container path")
            .to_string()
            .contains("missing verified container path")
    );
}

#[test]
fn keys_parse_validates_kek_levels_checkpoints_and_keyring() {
    let ctr = json!({
        "path": [
            { "manifestHash": "mh-r", "state": { "containerId": "ctr-r", "organizationId": "org-a", "epoch": 1 } },
            { "manifestHash": "mh-l", "state": { "containerId": "ctr-l", "organizationId": "org-a", "epoch": 2 } }
        ],
        "containerKeks": [
            { "containerId": "ctr-r", "containerKeyEpochId": "ep-r1", "containerKeyEpoch": 1 },
            { "containerId": "ctr-l", "containerKeyEpochId": "ep-l2", "containerKeyEpoch": 2 }
        ]
    });
    let ctr_ref = VerifiedContainerProjectionRef::from_verified(&ctr);
    assert_eq!(
        parse_container_projection_leaf_meta(ctr_ref).expect("leaf meta"),
        ("mh-l".to_owned(), "ep-l2".to_owned())
    );
    let levels = parse_container_kek_levels(ctr_ref).expect("kek levels");
    assert_eq!(levels.leaf_container_id, "ctr-l");
    assert_eq!(levels.leaf_epoch_id, "ep-l2");
    assert_eq!(levels.leaf_epoch, 2);
    assert_eq!(
        levels.ancestor_refs().collect::<Vec<_>>(),
        vec![("ctr-r", "ep-r1")]
    );

    let mut bad_ep = ctr.clone();
    bad_ep["containerKeks"][1]["containerKeyEpoch"] = json!(u64::from(u32::MAX) + 1);
    assert!(
        parse_container_kek_levels(VerifiedContainerProjectionRef::from_verified(&bad_ep))
            .expect_err("epoch overflow must fail")
            .to_string()
            .contains("exceeds u32")
    );
    assert!(
        parse_container_path_checkpoints(
            VerifiedContainerProjectionRef::from_verified(&json!({ "path": [] })),
            "2026-01-01T00:00:00Z"
        )
        .expect_err("empty path must fail")
        .to_string()
        .contains("non-empty path")
    );

    let bundle_kr = json!({ "sealedKeyring": { "iv": "iv1", "sealed": "ct1" } });
    assert_eq!(
        parse_bundle_sealed_keyring(ContentKeyBundleWire::from_wire(&bundle_kr)),
        Some(("iv1", "ct1"))
    );
    assert_eq!(
        parse_bundle_sealed_keyring(ContentKeyBundleWire::from_wire(
            &json!({ "sealedKeyring": null })
        )),
        None
    );
}

#[test]
fn trust_parse_extracts_org_ids_signers_groups_and_policies() {
    // container_projection_org_id must ignore documentManifest; projection_org_id prefers it.
    let hybrid = json!({
        "documentManifest": { "state": { "organizationId": "org-doc" } },
        "path": [{
            "state": {
                "organizationId": "org-ctr",
                "referencedPrincipalHeads": [{
                    "principalType": "group",
                    "principalId": "grp-1",
                    "version": 1,
                    "keyEpoch": 1,
                    "keyFingerprint": "fp-g",
                    "stateHash": "sh-g"
                }]
            },
            "event": { "event": { "signerUserId": "u1", "signerDeviceId": "root", "signerKeyFingerprint": "fp1" } }
        }]
    });
    let served = ServedProjectionRef::from_wire(&hybrid);
    assert_eq!(container_projection_org_id(served), Some("org-ctr"));
    assert_eq!(projection_org_id(served), Some("org-doc"));

    let mut signers = Vec::new();
    for_each_projection_signer(served, &mut |t| signers.push((t.user_id, t.device_id)));
    assert_eq!(signers, vec![("u1", "root")]);
    let mut groups = Vec::new();
    collect_projection_group_refs(served, &mut groups);
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].organization_id, "org-ctr");
    assert_eq!(groups[0].head.principal_id, "grp-1");

    // Policy signers sort strictly ascending by version and reject version 0.
    let policy = json!({
        "previousStates": [{
            "state": {
                "version": 2,
                "signerUserId": "u2",
                "signerDeviceId": "root",
                "signerUserKeyFingerprint": "fp2"
            }
        }],
        "currentState": {
            "version": 1,
            "keyEpoch": 1,
            "stateHash": "sh-1",
            "keyFingerprint": "fp-k",
            "encapsulationPublicKey": "pk-b64",
            "signerUserId": "u1",
            "signerDeviceId": "root",
            "signerUserKeyFingerprint": "fp1"
        },
        "currentProjection": [{ "userId": "u1" }],
        "currentMemberEnvelopes": {
            "envelopes": [{
                "userId": "u1",
                "memberKeyFingerprint": "mkf",
                "kemCipherText": "ct",
                "wrappedKey": "wk"
            }]
        }
    });
    let ordered = parse_ordered_policy_signers(PolicyBundleWire::from_wire(&policy))
        .expect("ordered policy signers");
    assert_eq!(ordered[0].1.user_id, "u1");
    assert_eq!(ordered[1].1.user_id, "u2");

    let verified_policy = VerifiedPolicyBundleRef::from_verified_json(&policy);
    let grp_ref = parse_verified_group_policy_ref(verified_policy, "grp-1").expect("group ref");
    assert_eq!(grp_ref.member_user_ids, vec!["u1"]);
    let envs: Vec<_> = parse_current_member_envelopes(verified_policy)
        .expect("envelopes")
        .collect();
    assert_eq!(envs.len(), 1);
    assert_eq!(envs[0].member_key_fingerprint, "mkf");

    assert!(
        parse_ordered_policy_signers(PolicyBundleWire::from_wire(
            &json!({ "currentState": { "version": 0 } })
        ))
        .expect_err("version 0 must fail")
        .to_string()
        .contains("positive version")
    );
}

fn bundle_with_signer_and_group(org_id: &str, user_id: &str, group_id: &str) -> serde_json::Value {
    json!({
        "state": {
            "organizationId": org_id,
            "referencedPrincipalHeads": [{
                "principalType": "group",
                "principalId": group_id,
                "version": 1,
                "keyEpoch": 1,
                "keyFingerprint": "fp-g",
                "stateHash": "sh-g"
            }]
        },
        "event": {
            "event": {
                "signerUserId": user_id,
                "signerDeviceId": "root",
                "signerKeyFingerprint": "fp-u"
            }
        }
    })
}

#[test]
fn visit_projection_bundles_covers_all_branches_and_keeps_signer_only_leaves_out_of_groups() {
    let nested_auth = json!({
        "path": [bundle_with_signer_and_group("org-1", "u-nested-auth", "grp-nested-auth")]
    });
    let proj = json!({
        "path": [bundle_with_signer_and_group("org-1", "u-path", "grp-path")],
        "documentManifestHistory": [
            bundle_with_signer_and_group("org-1", "u-doc-hist", "grp-doc-hist")
        ],
        "documentContainerManifestHistory": [
            bundle_with_signer_and_group("org-1", "u-doc-ctr-hist", "grp-doc-ctr-hist")
        ],
        "containerKeks": [{
            "containerManifestHistory": [
                bundle_with_signer_and_group("org-1", "u-kek-hist", "grp-kek-hist")
            ]
        }],
        "linkedContainerPublicPaths": [{
            "path": [bundle_with_signer_and_group("org-1", "u-linked", "grp-linked")]
        }],
        "documentManifestContainerPaths": [[
            bundle_with_signer_and_group("org-1", "u-doc-ctr", "grp-doc-ctr")
        ]],
        "documentManifest": bundle_with_signer_and_group("org-1", "u-doc-manifest", "grp-doc-manifest"),
        "authorizingContainerPaths": [{
            "path": [bundle_with_signer_and_group("org-1", "u-auth", "grp-auth")],
            "authorizingContainerPaths": [nested_auth]
        }],
        "deletion": bundle_with_signer_and_group("org-1", "u-deletion", "grp-deletion-ignored"),
        "contentKeyBundle": {
            "signedBundle": {
                "state": {
                    "organizationId": "org-1",
                    "referencedPrincipalHeads": [{
                        "principalType": "group",
                        "principalId": "grp-ckb-ignored",
                        "version": 1,
                        "keyEpoch": 1,
                        "keyFingerprint": "fp-g",
                        "stateHash": "sh-g"
                    }]
                },
                "signerUserId": "u-ckb",
                "signerDeviceId": "root",
                "signerKeyFingerprint": "fp-ckb"
            }
        }
    });
    let served = ServedProjectionRef::from_wire(&proj);
    let mut signers = Vec::new();
    for_each_projection_signer(served, &mut |t| signers.push(t.user_id));
    assert_eq!(
        signers,
        vec![
            "u-path",
            "u-doc-hist",
            "u-doc-ctr-hist",
            "u-kek-hist",
            "u-linked",
            "u-doc-ctr",
            "u-doc-manifest",
            "u-deletion",
            "u-ckb",
            "u-auth",
            "u-nested-auth",
        ]
    );
    let mut groups = Vec::new();
    collect_projection_group_refs(served, &mut groups);
    let group_ids: Vec<&str> = groups
        .iter()
        .map(|g| g.head.principal_id.as_str())
        .collect();
    assert_eq!(
        group_ids,
        vec![
            "grp-path",
            "grp-doc-hist",
            "grp-doc-ctr-hist",
            "grp-kek-hist",
            "grp-linked",
            "grp-doc-ctr",
            "grp-doc-manifest",
            "grp-auth",
            "grp-nested-auth",
        ]
    );
}
