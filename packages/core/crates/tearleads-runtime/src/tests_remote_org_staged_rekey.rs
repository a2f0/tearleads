#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_core::canonical::StringSet;
use tearleads_engine::admin::policy_journal::AuthoredPrincipalMutation;
use tearleads_engine::sync::mutations::ContainerMutationPlanHead;
use tearleads_engine::sync::mutations::carried_rekey_stages_policy::{
    collect_missing_carried_entries, expand_policy_staged_resign_targets,
    should_stage_policy_mutations,
};

use crate::commands_remote_org_remat::{set_carried_rekey_stage_id, set_container_mutations};
use crate::commands_remote_org_remat_plan::PlannedGroupBatch;
use crate::commands_remote_org_remat_staged::partition_group_batch_mutations;

#[path = "tests_remote_org_staged_driver.rs"]
mod driver_tests;

pub(super) fn dummy_head(cid: &str) -> ContainerMutationPlanHead {
    ContainerMutationPlanHead {
        container_id: cid.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        metadata_document_id: format!("meta-{cid}"),
        system_slot: None,
        epoch: 2,
        event_hash: "a".repeat(64),
        manifest_hash: "b".repeat(64),
        body: json!({}),
        event: json!({}),
        manifest: json!({}),
        state: json!({}),
        key_epoch: None,
        keyring: None,
        previous_keyring: None,
        wraps: Vec::new(),
        effective_access_level: "write".to_owned(),
    }
}

#[test]
fn partition_group_batch_separates_inline_grants_from_staged_carried_rekeys() {
    let batch = PlannedGroupBatch {
        heads: vec![
            dummy_head("ctr-top"),
            dummy_head("ctr-intermediate"),
            dummy_head("ctr-grandchild"),
            dummy_head("ctr-carried"),
        ],
        requests: vec![
            json!({ "id": "ctr-top" }),
            json!({ "id": "ctr-intermediate" }),
            json!({ "id": "ctr-grandchild" }),
            json!({ "id": "ctr-carried" }),
        ],
        carried_container_ids: StringSet::from_iter([
            "ctr-intermediate".to_owned(),
            "ctr-carried".to_owned(),
        ]),
    };

    let (inline_requests, carried_entries) = partition_group_batch_mutations(&batch);
    assert_eq!(
        inline_requests,
        vec![
            json!({ "id": "ctr-top" }),
            json!({ "id": "ctr-grandchild" })
        ]
    );
    assert_eq!(
        carried_entries,
        vec![
            (
                "ctr-intermediate".to_owned(),
                json!({ "id": "ctr-intermediate" })
            ),
            ("ctr-carried".to_owned(), json!({ "id": "ctr-carried" })),
        ]
    );
}

#[test]
fn carried_rekey_stage_id_sets_and_clears_on_group_policy_mutation() {
    let mut mutation = AuthoredPrincipalMutation::Compound {
        group_id: "grp-1".to_owned(),
        request: json!({
            "groupPolicy": { "state": {} },
            "organizationPolicy": { "state": {} }
        }),
    };

    set_container_mutations(&mut mutation, "groupPolicy", vec![json!({ "k": 1 })]).unwrap();
    set_carried_rekey_stage_id(&mut mutation, "groupPolicy", Some("stage-abc")).unwrap();
    let AuthoredPrincipalMutation::Compound { ref request, .. } = mutation else {
        panic!("expected Compound");
    };
    assert_eq!(request["groupPolicy"]["carriedRekeyStageId"], "stage-abc");
    assert_eq!(
        request["groupPolicy"]["containerMutations"],
        json!([{ "k": 1 }])
    );

    set_carried_rekey_stage_id(&mut mutation, "groupPolicy", None).unwrap();
    let AuthoredPrincipalMutation::Compound { ref request, .. } = mutation else {
        panic!("expected Compound");
    };
    assert!(request["groupPolicy"].get("carriedRekeyStageId").is_none());
}

#[test]
fn expand_policy_staged_resign_cascades_and_rejects_inline_child_below_stale_ancestor() {
    let heads = vec![
        dummy_head("ctr-root"),
        dummy_head("ctr-mid"),
        dummy_head("ctr-leaf"),
    ];
    let authored_paths = vec![
        json!({ "path": [{ "state": { "containerId": "ctr-root" } }] }),
        json!({
            "path": [
                { "state": { "containerId": "ctr-root" } },
                { "state": { "containerId": "ctr-mid" } }
            ]
        }),
        json!({
            "path": [
                { "state": { "containerId": "ctr-root" } },
                { "state": { "containerId": "ctr-mid" } },
                { "state": { "containerId": "ctr-leaf" } }
            ]
        }),
    ];

    // Both mid and leaf staged: stale mid cascades to leaf.
    let both_staged = StringSet::from_iter(["ctr-mid".to_owned(), "ctr-leaf".to_owned()]);
    assert_eq!(
        expand_policy_staged_resign_targets(
            &heads,
            &authored_paths,
            &both_staged,
            &["ctr-mid".to_owned()]
        )
        .unwrap(),
        Some(vec!["ctr-mid".to_owned(), "ctr-leaf".to_owned()])
    );

    // Inline leaf under stale staged mid: returns Ok(None) so caller rebuilds.
    let only_mid_staged = StringSet::from_iter(["ctr-mid".to_owned()]);
    assert_eq!(
        expand_policy_staged_resign_targets(
            &heads,
            &authored_paths,
            &only_mid_staged,
            &["ctr-mid".to_owned()]
        )
        .unwrap(),
        None
    );

    // Unexpected stale containerId outside carried set fails with Protocol error.
    assert!(
        expand_policy_staged_resign_targets(
            &heads,
            &authored_paths,
            &both_staged,
            &["ctr-root".to_owned()]
        )
        .is_err()
    );

    // Missing entry lookup rejects inline IDs and returns carried entries only.
    let reqs = vec![json!(1), json!(2), json!(3)];
    assert!(
        collect_missing_carried_entries(&heads, &reqs, &both_staged, &["ctr-root".to_owned()])
            .is_none()
    );
    assert_eq!(
        collect_missing_carried_entries(&heads, &reqs, &both_staged, &["ctr-leaf".to_owned()]),
        Some(vec![("ctr-leaf".to_owned(), json!(3))])
    );
    assert!(!should_stage_policy_mutations(&reqs, &[]));
}
