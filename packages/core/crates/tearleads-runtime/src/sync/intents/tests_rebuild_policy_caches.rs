//! Tests that `SyncRefreshRootLane` clears derived principal policy/history
//! SQLite caches and live in-memory group policies / cited directories when
//! `clear_principal_policy_caches` is set, while preserving checkpoints and
//! all other security anchors.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_engine::sync::mutations::author::GroupPrincipalPolicyRef;
use tearleads_proto::engine::v1::{SyncRefreshRootLaneRequest, SyncRefreshRootLaneResponse};

use crate::host_bridge::HostStoragePort;
use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::tests_proto_dispatch::ProtoHarness;

const ORG_B: &str = "88888888-8888-4888-8888-888888888888";
const GROUP_A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GROUP_B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const DERIVED_TABLES: [&str; 8] = [
    "organization_policy_directories",
    "principal_history_entries",
    "principal_history_nodes",
    "principal_history_prefixes",
    "principal_history_stages",
    "principal_key_envelope_archive",
    "principal_policy_bundles",
    "principal_policy_bundle_references",
];

fn make_group_ref(id: &str) -> GroupPrincipalPolicyRef {
    GroupPrincipalPolicyRef {
        principal_id: id.to_owned(),
        version: 2,
        key_epoch: 1,
        state_hash: "c".repeat(64),
        key_fingerprint: format!("fp-{id}"),
        encapsulation_public_key_b64: "AAAA".to_owned(),
        member_user_ids: Vec::new(),
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads: Vec::new(),
    }
}

pub(crate) fn authed_harness() -> ProtoHarness {
    let (host, state, _actor) = setup_authed_engine(true);
    ProtoHarness { host, state }
}

pub(crate) fn exec_sql(engine: &ProtoHarness, sql: &str) {
    let mut storage = HostStoragePort::new(&engine.host);
    let _ = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
}

fn seed_bundle_row(engine: &ProtoHarness, kind: &str, id: &str) {
    exec_sql(
        engine,
        &format!(
            r#"INSERT INTO "principal_policy_bundles"
                 (principal_type, principal_id, state_hash, is_current, identity_bundle_format,
                  current_state_json, current_payload_json, current_projection_json,
                  current_grants_json, current_member_envelopes_json, previous_states_json, updated_at)
               VALUES ('{kind}', '{id}', 'sh-{id}', 1, 1, '{{}}', '{{}}', '[]', '[]', '[]', '[]', '2026-04-01T00:00:00.000Z')"#
        ),
    );
}

pub(crate) fn count_rows(engine: &ProtoHarness, table: &str) -> i64 {
    let mut storage = HostStoragePort::new(&engine.host);
    let res = storage
        .exec(&SqlQuery {
            sql: format!(r#"SELECT COUNT(*) AS n FROM "{table}""#),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows[0].columns.get("n") {
        Some(SqlValue::Integer(n)) => *n,
        _ => -1,
    }
}

fn seed_org_policy_caches(engine: &ProtoHarness, org: &str, grp: &str) {
    exec_sql(
        engine,
        &format!(
            r#"INSERT INTO "principal_policy_checkpoints"
                 (principal_type, principal_id, organization_id, version, state_hash, updated_at)
               VALUES
                 ('organization', '{org}', '{org}', 4, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2026-04-01T00:00:00.000Z'),
                 ('group', '{grp}', '{org}', 2, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '2026-04-01T00:00:00.000Z')"#
        ),
    );
    for (kind, id) in [("organization", org), ("group", grp)] {
        seed_bundle_row(engine, kind, id);
        exec_sql(
            engine,
            &format!(
                r#"INSERT INTO "principal_policy_bundle_references"
                     (principal_type, principal_id, version, state_hash, key_epoch, key_fingerprint, bundle_version, bundle_state_hash)
                   VALUES ('{kind}', '{id}', 1, 'sh-{id}', 1, 'fp-{id}', 1, 'sh-{id}')"#
            ),
        );
    }
    for sql in [
        format!(
            r#"INSERT INTO "principal_history_entries"
                 (scope_id, organization_id, leaf_hash, identity_bundle_format, entry_json)
               VALUES ('s-{org}', '{org}', 'leaf-{org}', 1, '{{}}')"#
        ),
        format!(
            r#"INSERT INTO "principal_history_nodes"
                 (scope_id, organization_id, hash, reference_count, managed, left_hash, right_hash)
               VALUES ('s-{org}', '{org}', 'node-{org}', 1, 1, 'l', 'r')"#
        ),
        format!(
            r#"INSERT INTO "principal_history_prefixes"
                 (scope_id, organization_id, version, identity_bundle_format, head_json, current_json, progress, root_hash)
               VALUES ('s-{org}', '{org}', 1, 1, '{{}}', '{{}}', 'p-{org}', 'node-{org}')"#
        ),
        format!(
            r#"INSERT INTO "principal_history_stages"
                 (id, organization_id, scope_id, identity_bundle_format, current_json, after_version, complete, touched_at, progress, root_hash)
               VALUES ('stg-{org}', '{org}', 's-{org}', 1, '{{}}', 1, 1, 100, 'sp-{org}', NULL)"#
        ),
        format!(
            r#"INSERT INTO "principal_key_envelope_archive"
                 (organization_id, principal_type, principal_id, key_fingerprint, version, envelopes_json)
               VALUES ('{org}', 'group', '{grp}', 'fp-{grp}', 1, '[]')"#
        ),
        format!(
            r#"INSERT INTO "organization_policy_directories"
                 (organization_id, version, state_hash, payload_ciphertext_hash, ciphertext)
               VALUES ('{org}', 1, 'sh-{org}', 'pch-{org}', 'e30=')"#
        ),
    ] {
        exec_sql(engine, &sql);
    }
}

fn seed_orphan_and_anchors(engine: &ProtoHarness) {
    seed_bundle_row(engine, "group", "orphan-grp");
    for sql in [
        format!(
            r#"INSERT INTO "principal_grant_retirements" (organization_id, container_id, principal_id, policy_state_hash)
               VALUES ('{ORG_ID}', 'ctr-ret', '{GROUP_A}', 'sh-ret')"#
        ),
        format!(
            r#"INSERT INTO "principal_mutation_journal" (scope_id, organization_id, identity_bundle_format, serialized_request, signature)
               VALUES ('scope-mut', '{ORG_ID}', 1, '{{}}', 'sig')"#
        ),
        format!(
            r#"INSERT INTO "organization_founders" (organization_id, user_id, signing_key_fingerprint, genesis_state_hash)
               VALUES ('{ORG_ID}', 'u-founder', 'fp-founder', 'gh-founder')"#
        ),
    ] {
        exec_sql(engine, &sql);
    }
}

pub(crate) fn try_proto_refresh(
    engine: &mut ProtoHarness,
    org: Option<&str>,
    clear: bool,
) -> Result<SyncRefreshRootLaneResponse, Box<dyn std::error::Error>> {
    engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncRefreshRootLane",
        &SyncRefreshRootLaneRequest {
            confirm_root_child_listing: true,
            include_active_root_child_lane: false,
            organization_id: org.map(str::to_owned),
            clear_principal_policy_caches: clear,
        },
    )
}

fn call_proto_refresh(engine: &mut ProtoHarness, org: Option<&str>, clear: bool) {
    let _ = try_proto_refresh(engine, org, clear).unwrap();
}

#[test]
fn sync_refresh_root_lane_clears_policy_caches_and_preserves_checkpoints() {
    let mut engine = authed_harness();
    seed_org_policy_caches(&engine, ORG_ID, GROUP_A);
    seed_org_policy_caches(&engine, ORG_B, GROUP_B);
    seed_orphan_and_anchors(&engine);

    {
        let sync = engine.state.sync.as_mut().unwrap();
        let exec = sync.executor.as_mut().unwrap();
        exec.merge_group_policy(make_group_ref(GROUP_A));
        exec.merge_group_policy(make_group_ref(GROUP_B));
        exec.prime_verified_doc_projection("doc-cached".to_owned(), json!({ "cached": true }));
        exec.prime_verified_container_projection(
            "ctr-cached".to_owned(),
            json!({ "cached": true }),
        );
        sync.engine
            .held_citations_mut()
            .insert_directory_payload("d".repeat(64), json!({ "organizationId": ORG_ID }));
    }

    // 1. Default `clear_principal_policy_caches: false` preserves all derived and live caches.
    call_proto_refresh(&mut engine, None, false);
    assert_eq!(count_rows(&engine, "principal_policy_bundles"), 5);
    let sync = engine.state.sync.as_ref().unwrap();
    let exec = sync.executor.as_ref().unwrap();
    assert_eq!(exec.group_policies().len(), 2);
    assert!(exec.cached_verified_doc_projection("doc-cached").is_some());
    assert!(exec.has_prefetched_doc_projection("doc-cached"));
    assert!(
        exec.cached_verified_container_projection("ctr-cached")
            .is_some()
    );
    assert_eq!(sync.engine.held_citations().directories.len(), 1);

    // 2. Org-scoped clear drops ORG_ID SQLite rows, GROUP_A in memory, cited directories,
    // and cached document/container projections so later syncs re-warm group policies.
    call_proto_refresh(&mut engine, Some(ORG_ID), true);
    assert_eq!(count_rows(&engine, "principal_policy_bundles"), 3);
    assert_eq!(count_rows(&engine, "organization_policy_directories"), 1);
    assert_eq!(count_rows(&engine, "principal_history_entries"), 1);
    let sync = engine.state.sync.as_ref().unwrap();
    let exec = sync.executor.as_ref().unwrap();
    let policies = exec.group_policies();
    assert!(!policies.contains_key(GROUP_A));
    assert!(policies.contains_key(GROUP_B));
    assert!(exec.cached_verified_doc_projection("doc-cached").is_none());
    assert!(!exec.has_prefetched_doc_projection("doc-cached"));
    assert!(
        exec.cached_verified_container_projection("ctr-cached")
            .is_none()
    );
    assert!(sync.engine.held_citations().directories.is_empty());
    assert_eq!(count_rows(&engine, "principal_policy_checkpoints"), 4);

    // 3. Global Rebuild clear wipes all 7 derived tables (including orphan), all group
    // policies, and cached projections while keeping checkpoints and security anchors.
    {
        let sync = engine.state.sync.as_mut().unwrap();
        sync.executor
            .as_mut()
            .unwrap()
            .prime_verified_doc_projection("doc-cached-2".to_owned(), json!({ "cached": true }));
        sync.engine
            .held_citations_mut()
            .insert_directory_payload("e".repeat(64), json!({ "organizationId": ORG_B }));
    }
    call_proto_refresh(&mut engine, None, true);
    for table in DERIVED_TABLES {
        assert_eq!(
            count_rows(&engine, table),
            0,
            "expected {table} to be cleared"
        );
    }
    let sync = engine.state.sync.as_ref().unwrap();
    let exec = sync.executor.as_ref().unwrap();
    assert!(exec.group_policies().is_empty());
    assert!(
        exec.cached_verified_doc_projection("doc-cached-2")
            .is_none()
    );
    assert!(sync.engine.held_citations().directories.is_empty());
    assert_eq!(count_rows(&engine, "principal_policy_checkpoints"), 4);
    assert_eq!(count_rows(&engine, "principal_grant_retirements"), 1);
    assert_eq!(count_rows(&engine, "principal_mutation_journal"), 1);
    assert_eq!(count_rows(&engine, "organization_founders"), 1);
}

#[test]
fn sync_refresh_root_lane_cancels_and_requeues_inflight_live_document_sync() {
    let mut engine = authed_harness();
    {
        let sync = engine.state.sync.as_mut().unwrap();
        sync.executor
            .as_mut()
            .unwrap()
            .merge_group_policy(make_group_ref(GROUP_A));
        sync.engine
            .request_document_sync("local-inflight".to_owned(), "doc-inflight".to_owned());
    }
    let _ = call_ok(&engine.host, &mut engine.state, "syncStep", &json!({}));
    let inflight_req_id = {
        let sync = engine.state.sync.as_ref().unwrap();
        let ops = sync.driver.in_flight_live_document_ops();
        assert_eq!(ops.len(), 1, "expected one in-flight live DocumentSync");
        assert_eq!(ops[0].1, "local-inflight");
        assert_eq!(ops[0].2, "doc-inflight");
        sync.driver
            .active_http_request_ids()
            .into_iter()
            .last()
            .unwrap()
    };

    call_proto_refresh(&mut engine, None, true);
    {
        let sync = engine.state.sync.as_mut().unwrap();
        assert!(sync.executor.as_ref().unwrap().group_policies().is_empty());
        assert!(sync.driver.cancel_inflight_live_sync().is_none());
    }

    // Settling the cancelled op drops its stale response without failing the lane,
    // frees the background slot for Rebuild's root listing, and leaves the document queued.
    let after_cancel = call_ok(
        &engine.host,
        &mut engine.state,
        "syncDeliverHttpError",
        &json!({ "requestId": inflight_req_id, "message": "stale" }),
    );
    assert!(
        after_cancel["pendingDocumentSyncs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["documentId"] == "doc-inflight"),
        "expected cancelled document sync to remain queued: {after_cancel}"
    );
    assert!(
        after_cancel["lastLaneErrors"].is_null()
            || after_cancel["lastLaneErrors"]
                .as_object()
                .is_none_or(serde_json::Map::is_empty)
    );
    let (root_req_id, _, root_url, _) =
        find_http_effect(&after_cancel).expect("rebuild root parent-lane crawl after cancel");
    assert!(
        root_url.contains("/containers/parent-lanes/query"),
        "unexpected url {root_url}"
    );

    // Once the root parent-lane listing finishes, the re-queued document sync restarts fresh.
    let after_root = deliver_http_json(
        &engine.host,
        &mut engine.state,
        root_req_id,
        200,
        &json!({
            "results": [{
                "laneId": "root",
                "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
            }]
        }),
    );
    assert!(
        find_http_effect(&after_root).is_some(),
        "expected fresh projection fetch for restarted document sync"
    );
    let restarted = engine
        .state
        .sync
        .as_ref()
        .unwrap()
        .driver
        .in_flight_live_document_ops();
    assert_eq!(restarted.len(), 1);
    assert_eq!(
        (restarted[0].1, restarted[0].2),
        ("local-inflight", "doc-inflight")
    );
}

#[test]
fn sync_refresh_root_lane_refuses_policy_clear_when_offline_or_logged_out() {
    let mut engine = authed_harness();
    seed_org_policy_caches(&engine, ORG_ID, GROUP_A);
    engine
        .state
        .sync
        .as_mut()
        .unwrap()
        .executor
        .as_mut()
        .unwrap()
        .merge_group_policy(make_group_ref(GROUP_A));
    for (is_logout, expected_tag, expect_live_policy) in [
        (false, "sync_offline", true),
        (true, "sync_logged_out", false),
    ] {
        let _ = if is_logout {
            crate::test_host::sync_logout_with_revoke_proto(
                &engine.host,
                &mut engine.state,
                Some(false),
            )
        } else {
            crate::test_host::sync_set_online_proto(&engine.host, &mut engine.state, false)
        };
        let err = try_proto_refresh(&mut engine, None, true).unwrap_err();
        assert!(
            err.to_string().contains(expected_tag),
            "expected {expected_tag} refusal, got {err:?}"
        );
        assert_eq!(count_rows(&engine, "principal_policy_bundles"), 2);
        assert_eq!(count_rows(&engine, "principal_key_envelope_archive"), 1);
        if expect_live_policy {
            let sync = engine.state.sync.as_ref().unwrap();
            assert_eq!(sync.executor.as_ref().unwrap().group_policies().len(), 1);
        }
    }
}
