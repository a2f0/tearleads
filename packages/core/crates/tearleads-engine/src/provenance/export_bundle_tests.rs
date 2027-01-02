//! What a `.tlproof` export takes from the answers of the server.
//!
//! An artifact or a user that is left out makes a proof that nobody can verify.

#![allow(clippy::unwrap_used)]

use std::collections::{BTreeMap, BTreeSet};

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_core::keying::document::peer_claim::PEER_CLAIM_METADATA_KEY_PREFIX;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::provenance::MAX_PROVENANCE_UPDATES;

use super::export_bundle::{add_pulled_updates, extract_projection_artifacts};
use super::export_policy::{PendingPolicySource, ingest_policy_history_page};
use super::export_read::own_peer_claims;
use super::export_test_fixture::make_empty_export_work;
use super::test_fixture::ORG_ID;
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;

/// A manifest whose event stands next to its body.
fn flat(name: &str) -> Value {
    json!({
        "manifestHash": format!("hash-{name}"),
        "manifest": name,
        "body": format!("body-{name}"),
        "event": { "signerUserId": format!("signer-{name}") },
    })
}

/// A manifest whose event and body are in an object of their own.
fn nested(name: &str) -> Value {
    json!({
        "manifestHash": format!("hash-{name}"),
        "manifest": name,
        "event": {
            "body": format!("body-{name}"),
            "event": { "signerUserId": format!("signer-{name}") },
        },
    })
}

/// What the proof holds for each of `names`.
fn exported(names: &[&str]) -> Vec<Value> {
    names
        .iter()
        .map(|name| {
            json!({
                "body": format!("body-{name}"),
                "event": { "signerUserId": format!("signer-{name}") },
                "manifest": name,
            })
        })
        .collect()
}

fn parsed(bundles: &[String]) -> Vec<Value> {
    bundles
        .iter()
        .map(|bundle| serde_json::from_str(bundle).unwrap())
        .collect()
}

#[test]
fn every_manifest_of_a_projection_is_exported_once_with_its_signer() {
    let projection = json!({
        "documentManifestHistory": [flat("doc-1")],
        "documentManifestPredecessors": [nested("doc-2"), flat("doc-1")],
        "documentManifest": nested("doc-3"),
        "documentContainerManifestHistory": [flat("history")],
        "authorizingContainerPaths": [{
            "path": [flat("path"), flat("history")],
            "containerKeks": [{ "containerManifestHistory": [nested("kek"), flat("path")] }],
        }],
        "documentManifestContainerPaths": [[flat("older"), flat("kek")]],
        "contentKeyBundle": {
            "signedBundle": { "contentKeyEpoch": 2, "signerUserId": "signer-bundle" },
        },
    });
    let found = extract_projection_artifacts(&projection, ORG_ID).unwrap();

    let documents = ["doc-1", "doc-2", "doc-3"];
    let containers = ["history", "path", "kek", "older"];
    assert_eq!(parsed(&found.document_manifests), exported(&documents));
    assert_eq!(parsed(&found.container_manifests), exported(&containers));
    assert!(found.content_key_bundles_by_epoch.keys().eq([&2]));
    let signers = documents.iter().chain(&containers).chain(&["bundle"]);
    assert_eq!(
        found.cited_user_ids,
        signers.map(|name| format!("signer-{name}")).collect()
    );
}

#[test]
fn a_manifest_without_a_hash_is_left_out() {
    let projection = json!({
        "documentManifestHistory": [{ "manifest": "no hash" }, { "manifestHash": "" }, 7],
    });
    let found = extract_projection_artifacts(&projection, ORG_ID).unwrap();
    assert_eq!(found.document_manifests, Vec::<String>::new());
}

#[test]
fn the_writers_of_pulled_updates_are_cited() {
    let mut work = make_empty_export_work(None, None);
    let updates = ["ann", "ben"].map(|user| json!({ "writeHeader": { "writerUserId": user } }));
    add_pulled_updates(&mut work, &updates).unwrap();
    assert!(work.proj.cited_user_ids.iter().eq(["ann", "ben"]));
    assert_eq!(work.raw_updates, updates);

    work.raw_updates = vec![Value::Null; MAX_PROVENANCE_UPDATES];
    add_pulled_updates(&mut work, &[]).unwrap();
    add_pulled_updates(&mut work, &updates[..1]).unwrap_err();
}

#[test]
fn the_signers_of_a_principals_states_are_cited() {
    let mut source = PendingPolicySource {
        organization_id: ORG_ID.to_owned(),
        principal_type: ManagedPrincipalKind::Group,
        principal_id: "group".to_owned(),
        grant: "grant".to_owned(),
        after_version: 0,
        pages_fetched: 0,
        prep_attempts: 0,
        states_by_version: BTreeMap::new(),
    };
    let page = json!({
        "previousStates": [{ "state": { "version": 1, "signerUserId": "ann" } }],
        "currentState": { "version": 2, "signerUserId": "ben" },
    });
    let mut cited = BTreeSet::new();
    let policy = ingest_policy_history_page(&mut source, &page, &mut cited)
        .unwrap()
        .unwrap();
    assert_eq!(policy.state_chain.len(), 2);
    assert!(cited.iter().eq(["ann", "ben"]));
}

#[test]
fn only_what_a_peer_wrote_about_itself_is_its_claim() {
    let doc = LoroDoc::new();
    doc.set_peer_id(7).unwrap();
    let metadata = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let key = |peer| format!("{PEER_CLAIM_METADATA_KEY_PREFIX}{peer}");
    metadata.insert(&key(7), "mine").unwrap();
    metadata.insert(&key(8), 1).unwrap();
    metadata.insert("title", 1).unwrap();
    doc.commit();
    assert_eq!(
        own_peer_claims(&doc).unwrap(),
        [("7".to_owned(), "mine".to_owned())]
    );

    metadata.insert(&key(7), 1).unwrap();
    doc.commit();
    let refusal = own_peer_claims(&doc).unwrap_err().to_string();
    assert!(refusal.contains("non-string PeerClaim op authored by peer 7"));
}
