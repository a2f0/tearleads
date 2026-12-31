//! Replays the Lean model's `#2167` lineage-floor vectors (`formal/lean/vectors/access.json`,
//! `citedAncestorRegression`, `servedAncestorDescent`, and `documentFloors`,
//! modeled in `formal/lean/Tearleads/Access/LineageFloor.lean` and proved in
//! `formal/lean/Tearleads/Access/LineageFloorWalkProofs.lean` and
//! `formal/lean/Tearleads/Access/LineageFloorProofs.lean`) directly through
//! `projection_citations.rs` and `cited_paths_floors.rs`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingRefusalKind;

use super::super::SyncError;
use super::projection_citations::{
    assert_cited_ancestors_do_not_regress, assert_served_ancestors_descend_from_citations,
};
use super::projection_replay::{VerificationMemo, VerifiedContainerNode};
use crate::sync::crawl::cited_paths::{
    CitedContainerBundlesWireRef, CitedContainerEntriesRef, CitedContainerEntryRef,
    CitedContainerHeadsByIdRef, CitedContainerPathSlice,
};
use crate::sync::crawl::cited_paths_floors::{
    CitedPathFloors,
    assert_cited_ancestors_do_not_regress as assert_json_cited_ancestors_do_not_regress,
    assert_container_heads_descend_from_floors, collect_container_event_dependencies,
    descends_from,
};

const FIXTURE: &str = include_str!("../../../../../../../formal/lean/vectors/access.json");

fn tag(prefix: &str, id: u64) -> String {
    format!("{prefix}-{id}")
}

fn outcome_code(result: &Result<(), SyncError>) -> &'static str {
    match result {
        Ok(()) => "ok",
        Err(SyncError::Keying(refusal)) => match refusal.kind {
            KeyingRefusalKind::Verification(code) => code.as_str(),
            KeyingRefusalKind::PrincipalPolicyValidation(code) => code.as_str(),
            KeyingRefusalKind::Error => "error",
        },
        Err(_) => "other_error",
    }
}

fn build_floor_fixtures(fixture: &Value) -> (VerificationMemo, BTreeMap<String, Value>) {
    let mut memo = StringMap::new();
    let mut bundles = BTreeMap::new();
    for entry in fixture["floorGraph"]["nodes"]
        .as_array()
        .expect("floorGraph.nodes array")
    {
        let mh = tag("mh", entry["manifestHash"].as_u64().unwrap());
        let cid = tag("ctr", entry["containerId"].as_u64().unwrap());
        let org = tag("org", entry["orgId"].as_u64().unwrap());
        let epoch = entry["epoch"].as_u64().unwrap();
        let prev = entry["previousManifestHash"]
            .as_u64()
            .map(|id| tag("mh", id));
        let parent_mh = entry["parentManifestHash"].as_u64().map(|id| tag("mh", id));
        let deps: Vec<String> = entry["dependencyManifestHashes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| tag("mh", h.as_u64().unwrap()))
            .collect();
        let state = json!({
            "containerId": cid,
            "organizationId": org,
            "epoch": epoch,
            "previousManifestHash": prev,
            "parentManifestHash": parent_mh,
        });
        let bundle = json!({
            "manifestHash": mh,
            "event": { "event": { "dependencyManifestHashes": deps } },
            "state": state,
        });
        let node = VerifiedContainerNode {
            signer_user_id: "user-lean".to_owned(),
            container_id: cid,
            organization_id: org,
            parent_id: None,
            parent_manifest_hash: parent_mh,
            previous_manifest_hash: prev,
            dependency_manifest_hashes: deps,
            epoch,
            manifest_hash: mh.clone(),
            state,
            key_epoch: 1,
            bundle_canonical: String::new(),
        };
        let _ = bundles.insert(mh.clone(), bundle);
        let _ = memo.insert(mh, node);
    }
    (memo, bundles)
}

fn replay_section(
    fixture: &Value,
    section: &str,
    expected_codes: &[&str],
    mut run: impl FnMut(&Value) -> Result<(), SyncError>,
) {
    let cases = fixture[section].as_array().expect("vector section array");
    assert_ne!(cases.len(), 0);
    let mut seen = BTreeSet::new();
    for case in cases {
        let label = case["label"].as_str().unwrap();
        let expected = case["expect"].as_str().unwrap();
        seen.insert(expected);
        let actual = run(case);
        assert_eq!(
            outcome_code(&actual),
            expected,
            "{section} `{label}` diverged from Lean model"
        );
    }
    let want: BTreeSet<&str> = expected_codes.iter().copied().collect();
    assert_eq!(seen, want, "{section} outcome coverage mismatch");
}

#[test]
fn lean_lineage_floor_vectors_match_engine_verifiers() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("valid Lean access fixture JSON");
    let (memo, bundles) = build_floor_fixtures(&fixture);
    let entries_by_hash: StringMap<&Value> = bundles.iter().map(|(k, v)| (k.clone(), v)).collect();
    let entries_ref = CitedContainerEntriesRef::from_verified(&entries_by_hash);
    let event_deps = collect_container_event_dependencies(CitedContainerBundlesWireRef::from_wire(
        &entries_by_hash,
    ));

    assert!(!descends_from(
        entries_ref,
        CitedContainerEntryRef::from_verified(bundles.get(&tag("mh", 90)).unwrap()),
        CitedContainerEntryRef::from_verified(bundles.get(&tag("mh", 11)).unwrap()),
    ));

    replay_section(
        &fixture,
        "citedAncestorRegression",
        &["ok", "rollback", "duplicate_entry"],
        |case| {
            let cited_hashes: Vec<String> = case["citedAncestors"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| tag("mh", h.as_u64().unwrap()))
                .collect();
            let cited: Vec<&VerifiedContainerNode> = cited_hashes
                .iter()
                .map(|mh| memo.get(mh).unwrap())
                .collect();
            let prev_hash = case["previous"].as_u64().map(|h| tag("mh", h));
            let previous = prev_hash.as_deref().map(|mh| memo.get(mh).unwrap());
            let node_res = assert_cited_ancestors_do_not_regress(&cited, previous, &memo);
            if let Some(prev_mh) = prev_hash.as_deref() {
                let mut json_path: Vec<Value> = cited_hashes
                    .iter()
                    .map(|mh| bundles.get(mh).unwrap().clone())
                    .collect();
                json_path.push(bundles.get(prev_mh).unwrap().clone());
                let json_res = assert_json_cited_ancestors_do_not_regress(
                    CitedContainerPathSlice::from_verified(&json_path),
                    entries_ref,
                    Some(&event_deps),
                );
                assert_eq!(
                    outcome_code(&json_res),
                    outcome_code(&node_res),
                    "cited_paths_floors diverged from projection_citations on `{}`",
                    case["label"].as_str().unwrap_or("<unlabeled>"),
                );
            }
            node_res
        },
    );

    replay_section(
        &fixture,
        "servedAncestorDescent",
        &["ok", "rollback", "duplicate_entry"],
        |case| {
            let head = memo
                .get(&tag("mh", case["head"].as_u64().unwrap()))
                .unwrap();
            let served: Vec<VerifiedContainerNode> = case["servedAncestors"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| memo.get(&tag("mh", h.as_u64().unwrap())).unwrap().clone())
                .collect();
            assert_served_ancestors_descend_from_citations(head, &served, &memo)
        },
    );

    replay_section(
        &fixture,
        "documentFloors",
        &["ok", "rollback", "missing_dependency"],
        |case| {
            let cited_by_cid: StringMap<&Value> = case["citedByCid"]
                .as_array()
                .unwrap()
                .iter()
                .map(|pair| {
                    let cid = tag("ctr", pair[0].as_u64().unwrap());
                    let mh = tag("mh", pair[1].as_u64().unwrap());
                    (cid, bundles.get(&mh).unwrap())
                })
                .collect();
            let floor_by_cid: BTreeMap<String, Value> = case["floorByCid"]
                .as_array()
                .unwrap()
                .iter()
                .map(|pair| {
                    let cid = tag("ctr", pair[0].as_u64().unwrap());
                    let mh = tag("mh", pair[1].as_u64().unwrap());
                    (cid, bundles.get(&mh).unwrap().clone())
                })
                .collect();
            let floor_hashes: Vec<String> = case["floorManifestHashes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| tag("mh", h.as_u64().unwrap()))
                .collect();
            let floors = CitedPathFloors {
                floor_manifest_hashes: &floor_hashes,
                floor_by_container_id: (!floor_by_cid.is_empty()).then_some(&floor_by_cid),
                container_event_dependencies: None,
            };
            assert_container_heads_descend_from_floors(
                CitedContainerHeadsByIdRef::from_verified(&cited_by_cid),
                entries_ref,
                &floors,
            )
        },
    );
}
