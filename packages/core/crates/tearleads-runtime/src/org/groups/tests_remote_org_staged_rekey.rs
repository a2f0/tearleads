#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_core::canonical::StringSet;
use tearleads_engine::admin::policy_journal::AuthoredPrincipalMutation;
use tearleads_engine::sync::mutations::ContainerMutationPlanHead;
use tearleads_engine::sync::mutations::carried_rekey_stages_policy::{
    collect_missing_carried_entries, expand_policy_staged_resign_targets,
    should_stage_policy_mutations,
};

use crate::org::groups::commands_remote_org_remat::{
    set_carried_rekey_stage_id, set_container_mutations,
};
use crate::org::groups::commands_remote_org_remat_plan::PlannedGroupBatch;
use crate::org::groups::commands_remote_org_remat_staged::partition_group_batch_mutations;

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

#[test]
fn retryable_stage_conflicts_trigger_start_over_and_replan() {
    use tearleads_engine::sync::SyncError;
    use tearleads_engine::sync::current_folder::is_overtaken;
    use tearleads_engine::sync::mutations::{
        CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
        CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
        CODE_CARRIED_REKEY_STAGE_STALE, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    };

    use crate::org::groups::commands_remote_org_groups::ChangeBasis;

    let stage_err = |status: u16, code: &str| {
        SyncError::http_status(
            status,
            Some(code.to_owned()),
            "stage conflict".to_owned(),
            None,
            None,
        )
    };

    for (status, code) in [
        (409, CODE_CARRIED_REKEY_STAGE_STALE),
        (409, CODE_CARRIED_REKEY_STAGE_INCOMPLETE),
        (409, CODE_CARRIED_REKEY_STAGE_EXPIRED),
        (409, CODE_CARRIED_REKEY_STAGE_NOT_FOUND),
        (404, CODE_CARRIED_REKEY_STAGE_NOT_FOUND),
    ] {
        let err = stage_err(status, code);
        assert!(
            is_overtaken(&err),
            "expected is_overtaken true for {status} {code}"
        );
        let mut basis = ChangeBasis::Read {
            state_hash: "h".repeat(64),
            conflicts: 0,
        };
        assert!(
            basis.start_over_after(&err),
            "ChangeBasis::start_over_after must re-plan after {status} {code}"
        );
        assert!(matches!(basis, ChangeBasis::Unread { conflicts: 1, .. }));
    }

    // Quota exhaustion is retryable later, but neither it nor target mismatch triggers immediate re-plan.
    let limit_reached = stage_err(409, CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED);
    assert!(tearleads_engine::sync::mutations::is_retryable_stage_conflict(&limit_reached));
    for non_overtaken in [
        limit_reached,
        stage_err(409, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH),
    ] {
        assert!(!is_overtaken(&non_overtaken));
        let mut basis = ChangeBasis::Read {
            state_hash: "h".repeat(64),
            conflicts: 0,
        };
        assert!(!basis.start_over_after(&non_overtaken));
    }
}

#[test]
fn stale_staged_ancestor_of_inline_grant_yields_overtaken_conflict() {
    use tearleads_client::ports::HttpMethod;
    use tearleads_engine::admin::policy_journal::JournalSubmitOutcome;
    use tearleads_engine::sync::mutations::CODE_CARRIED_REKEY_STAGE_STALE;

    use crate::org::groups::commands_remote_org_groups::ChangeBasis;

    // Attempt 1: ctr-child is an inline grant strictly below staged ctr-parent.
    // When ctr-parent becomes stale, submit_staged_group_commit abandons the stage
    // and returns 409 carried_rekey_stage_stale.
    let ((res_1, _, _, methods_1), _) =
        driver_tests::resign_tests::run_group_resign_scenario(&["ctr-parent"], true, true);
    let err = res_1.unwrap_err();
    assert!(err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_STALE));
    assert!(methods_1.contains(&HttpMethod::Delete));

    // ChangeBasis::start_over_after accepts the conflict so execute_group_commit re-plans.
    let mut basis = ChangeBasis::Read {
        state_hash: "h".repeat(64),
        conflicts: 0,
    };
    assert!(basis.start_over_after(&err));
    assert!(matches!(basis, ChangeBasis::Unread { conflicts: 1, .. }));

    // Attempt 2 (re-planned): commits cleanly with zero DELETEs.
    let ((res_2, _, _, methods_2), _) =
        driver_tests::resign_tests::run_group_resign_scenario(&["ctr-parent"], true, false);
    assert!(matches!(
        res_2.unwrap(),
        JournalSubmitOutcome::Committed { .. }
    ));
    assert!(!methods_2.contains(&HttpMethod::Delete));
}

#[test]
fn group_policy_stage_driver_returns_citations_when_stale_head_unchanged() {
    use tearleads_client::ports::HttpMethod;
    use tearleads_engine::sync::SyncError;
    use tearleads_engine::sync::mutations::CODE_CARRIED_REKEY_STAGE_STALE;

    // Serve unchanged parent_v1 (same manifestHash): resign_stale_group_entries
    // abandons stage-grp-resign immediately and returns 409 with staleContainerIds.
    let ((res, _, uploaded_batches, seen_methods), _) =
        driver_tests::resign_tests::run_group_resign_scenario(
            &["ctr-parent", "ctr-child"],
            false,
            true,
        );
    let err = res.unwrap_err();
    assert!(err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_STALE));
    assert!(seen_methods.contains(&HttpMethod::Delete));
    assert_eq!(
        uploaded_batches.len(),
        1,
        "must not waste re-upload rounds when manifest head did not move"
    );
    let SyncError::HttpStatus(http_err) = err else {
        panic!("expected HttpStatus");
    };
    let body = http_err.body.unwrap();
    assert_eq!(
        body["staleContainerIds"],
        json!(["ctr-parent", "ctr-child"])
    );
    assert_eq!(body["userIds"], json!([driver_tests::STAGE_USER_ID]));
    assert_eq!(body["principalHeads"], json!([]));
}

#[test]
fn group_policy_stage_driver_resigns_stale_parent_and_cascades_to_child() {
    use tearleads_client::ports::HttpMethod;
    use tearleads_engine::admin::policy_journal::JournalSubmitOutcome;

    let ((result, rewrite, uploaded_batches, seen_methods), parent_v2_hash) =
        driver_tests::resign_tests::run_group_resign_scenario(
            &["ctr-parent", "ctr-child"],
            true,
            true,
        );
    assert!(matches!(
        result.unwrap(),
        JournalSubmitOutcome::Committed { .. }
    ));
    assert!(
        !seen_methods.contains(&HttpMethod::Delete),
        "successful resign must not abandon stage"
    );
    assert_eq!(uploaded_batches.len(), 2);
    assert_eq!(uploaded_batches[0], vec!["ctr-parent", "ctr-child"]);
    assert_eq!(uploaded_batches[1], vec!["ctr-parent", "ctr-child"]);
    assert_eq!(rewrite.group_batch.heads[1].epoch, 3);
    assert_eq!(
        rewrite.group_batch.requests[1]
            .pointer("/event/previousManifestHash")
            .and_then(|v| v.as_str()),
        Some(parent_v2_hash.as_str())
    );
    assert_eq!(
        rewrite.group_batch.heads[2]
            .state
            .get("parentManifestHash")
            .and_then(|v| v.as_str()),
        Some(rewrite.group_batch.heads[1].manifest_hash.as_str())
    );
    assert_eq!(
        rewrite.group_batch.requests[2]
            .pointer("/parentKekRef/containerKeyEpochId")
            .and_then(|v| v.as_str()),
        rewrite.group_batch.requests[1]
            .pointer("/keyEpoch/id")
            .and_then(|v| v.as_str())
    );
}
