//! Tests for [`tearleads_client::repos::principal_history::clear_principal_policy_caches`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::{checkpoints, principal_history as ph, principal_policy as pp};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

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

const SECURITY_ANCHOR_TABLES: [&str; 14] = [
    "principal_policy_checkpoints",
    "principal_grant_retirements",
    "principal_mutation_journal",
    "verified_session_roots",
    "trusted_user_identity_pins",
    "organization_observed_identity_pins",
    "organization_founders",
    "document_purge_checkpoints",
    "user_device_enrollments",
    "security_incidents",
    "access_manifest_checkpoints",
    "restored_checkpoints",
    "superseded_container_bindings",
    "transparency_log_pins",
];

const ANCHOR_SEED_SQL: &[&str] = &[
    r#"UPDATE "principal_policy_checkpoints"
       SET "version" = 7, "state_hash" = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
           "updated_at" = '2026-04-01T00:00:00.000Z'"#,
    r#"INSERT INTO "principal_grant_retirements" (organization_id, container_id, principal_id, policy_state_hash)
       VALUES ('org-a', 'ctr-1', 'group-a', 'sh-retire')"#,
    r#"INSERT INTO "principal_mutation_journal" (scope_id, organization_id, identity_bundle_format, serialized_request, signature)
       VALUES ('scope-j', 'org-a', 1, '{}', 'sig')"#,
    r#"INSERT INTO "verified_session_roots" (organization_id, container_id, create_signer_user_id, root_container_id, root_create_signer_user_id)
       VALUES ('org-a', 'root-a', 'u-1', 'root-a', 'u-1')"#,
    r#"INSERT INTO "trusted_user_identity_pins" (identity_trust_domain, user_id, format_version, signing_suite, signing_public_key, signing_key_fingerprint, encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, first_seen_at, provenance)
       VALUES ('https://api.example', 'u-1', 1, 'ml-dsa-87', 'pk', 'fp-u1', 'ml-kem-1024', 'epk', 'efp-u1', '2026-04-01T00:00:00.000Z', 'tofu')"#,
    r#"INSERT INTO "organization_observed_identity_pins" (identity_trust_domain, organization_id, user_id, format_version, signing_suite, signing_public_key, signing_key_fingerprint, encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, first_seen_at)
       VALUES ('https://api.example', 'org-a', 'u-2', 1, 'ml-dsa-87', 'pk2', 'fp-u2', 'ml-kem-1024', 'epk2', 'efp-u2', '2026-04-01T00:00:00.000Z')"#,
    r#"INSERT INTO "organization_founders" (organization_id, user_id, signing_key_fingerprint, genesis_state_hash)
       VALUES ('org-a', 'u-1', 'fp-u1', 'gh-1')"#,
    r#"INSERT INTO "document_purge_checkpoints" (document_id, organization_id, document_manifest_hash, purge_event_hash, updated_at)
       VALUES ('doc-1', 'org-a', 'mh-1', 'peh-1', '2026-04-01T00:00:00.000Z')"#,
    r#"INSERT INTO "user_device_enrollments" (identity_trust_domain, user_id, status, device_id, signing_public_key, signing_private_key, encapsulation_public_key, encapsulation_secret_key, key_epoch_secrets, chain_version, chain_state_hash, updated_at)
       VALUES ('https://api.example', 'u-1', 'enrolled', 'dev-1', 'dpk', 'dsk', 'epk', 'esk', '[]', 1, 'csh-1', '2026-04-01T00:00:00.000Z')"#,
    r#"INSERT INTO "security_incidents" (id, trust_domain, code, operation, object_kind, object_id, organization_id, evidence_hashes, detected_at, last_detected_at, occurrence_count)
       VALUES ('inc-1', 'https://api.example', 'policy_rollback', 'sync', 'group', 'group-a', 'org-a', '[]', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', 1)"#,
    r#"INSERT INTO "access_manifest_checkpoints" (object_kind, organization_id, object_id, epoch, manifest_hash, updated_at)
       VALUES ('container', 'org-a', 'ctr-1', 1, 'mh-1', '2026-04-01T00:00:00.000Z')"#,
    r#"INSERT INTO "restored_checkpoints" (object_kind, object_id, organization_id, position, hash)
       VALUES ('group', 'group-a', 'org-a', 7, 'sh-7')"#,
    r#"INSERT INTO "superseded_container_bindings" (container_id, organization_id, superseded_at)
       VALUES ('ctr-old', 'org-a', '2026-04-01T00:00:00.000Z')"#,
    r#"INSERT INTO "transparency_log_pins" (log_id, latest_seen_checkpoint_json, latest_witnessed_checkpoint_json, unwitnessed_checkpoints_json, updated_at)
       VALUES ('transparency.tearleads.com/v1/prod', '{}', NULL, '[]', '2026-04-01T00:00:00.000Z')"#,
];

fn count_rows(db: &mut NativeSqliteConnection, table: &str) -> i64 {
    let res = db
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

fn save_test_bundle(db: &mut NativeSqliteConnection, kind: &str, id: &str) {
    let hash = format!("hash-{id}");
    let bundle = pp::PrincipalPolicyBundle {
        principal_type: kind.to_owned(),
        principal_id: id.to_owned(),
        state_hash: hash.clone(),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: format!(r#"{{"version":1,"keyFingerprint":"fp-{id}"}}"#),
        current_payload_json: "{}".to_owned(),
        current_projection_json: "[]".to_owned(),
        current_grants_json: "[]".to_owned(),
        current_member_envelopes_json: "[]".to_owned(),
        previous_states_json: "[]".to_owned(),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    let reference = pp::PrincipalPolicyBundleReference {
        principal_type: kind.to_owned(),
        principal_id: id.to_owned(),
        version: 1,
        state_hash: hash.clone(),
        key_epoch: 1,
        key_fingerprint: format!("fp-{id}"),
        bundle_version: 1,
        bundle_state_hash: hash,
    };
    assert!(
        pp::save_current_principal_policy_bundle(db, &bundle, 1, None, None, &[reference]).unwrap()
    );
}

fn seed_org_derived_caches(db: &mut NativeSqliteConnection, org_id: &str, group_id: &str) {
    let _ = checkpoints::pin_principal_policy_owner(db, "organization", org_id, org_id).unwrap();
    let _ = checkpoints::pin_principal_policy_owner(db, "group", group_id, org_id).unwrap();
    save_test_bundle(db, "organization", org_id);
    save_test_bundle(db, "group", group_id);
    let scope = format!("scope:{org_id}");
    ph::write_principal_history_entries(
        db,
        &[ph::PrincipalHistoryEntry {
            scope_id: scope.clone(),
            organization_id: org_id.to_owned(),
            leaf_hash: format!("leaf-{org_id}"),
            identity_bundle_format: 1,
            entry_json: r#"{"state":{"stateHash":"h"}}"#.to_owned(),
        }],
    )
    .unwrap();
    ph::write_principal_history_nodes(
        db,
        &scope,
        org_id,
        &[ph::PrincipalHistoryProofNode {
            hash: format!("root-{org_id}"),
            left_hash: format!("l-{org_id}"),
            right_hash: format!("r-{org_id}"),
        }],
        &[ph::PrincipalHistoryRootDelta {
            hash: format!("root-{org_id}"),
            delta: 0,
        }],
    )
    .unwrap();
    assert!(
        ph::save_principal_history_prefix(
            db,
            &ph::PrincipalHistoryPrefix {
                scope_id: scope.clone(),
                organization_id: org_id.to_owned(),
                version: 1,
                identity_bundle_format: 1,
                head_json: "{}".to_owned(),
                current_json: "{}".to_owned(),
                progress: format!("prog-{org_id}"),
                root_hash: Some(format!("root-{org_id}")),
            },
            false,
        )
        .unwrap()
    );
    ph::save_principal_history_stage(
        db,
        &ph::PrincipalHistoryStage {
            id: format!("stage-{org_id}"),
            organization_id: org_id.to_owned(),
            scope_id: scope,
            identity_bundle_format: 1,
            current_json: "{}".to_owned(),
            after_version: 1,
            complete: true,
            touched_at: 100,
            progress: format!("sp-{org_id}"),
            root_hash: None,
        },
        None,
    )
    .unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "principal_key_envelope_archive"
                     (organization_id, principal_type, principal_id,
                      key_fingerprint, version, envelopes_json)
                   VALUES (?1, 'group', ?2, ?3, 1, '[]')"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(group_id.to_owned()),
                SqlValue::Text(format!("fp-{group_id}")),
            ],
        })
        .unwrap();
    ph::write_organization_policy_directories(
        db,
        &[ph::OrganizationPolicyDirectoryRow {
            organization_id: org_id.to_owned(),
            version: 1,
            state_hash: format!("hash-{org_id}"),
            payload_ciphertext_hash: format!("pch-{org_id}"),
            ciphertext: "e30=".to_owned(),
        }],
    )
    .unwrap();
}

#[test]
fn clear_principal_policy_caches_scopes_org_and_global_while_preserving_anchors() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    seed_org_derived_caches(&mut db, "org-a", "group-a");
    seed_org_derived_caches(&mut db, "org-b", "group-b");
    // Also seed an orphaned bundle row with no checkpoint entry.
    save_test_bundle(&mut db, "group", "group-orphan");
    for sql in ANCHOR_SEED_SQL {
        let _ = db
            .exec(&SqlQuery {
                sql: (*sql).to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }

    let anchor_counts_before: Vec<(&str, i64)> = SECURITY_ANCHOR_TABLES
        .iter()
        .map(|&t| (t, count_rows(&mut db, t)))
        .collect();
    for &(table, count) in &anchor_counts_before {
        assert!(count > 0, "expected seeded anchor rows in {table}");
    }

    // 1. Org-scoped clear removes only org-a rows and returns org-a's group IDs.
    let cleared_groups = ph::clear_principal_policy_caches(&mut db, Some("org-a")).unwrap();
    assert_eq!(cleared_groups, Some(vec!["group-a".to_owned()]));
    assert_eq!(count_rows(&mut db, "principal_policy_bundles"), 3);
    assert_eq!(count_rows(&mut db, "principal_policy_bundle_references"), 3);
    assert_eq!(count_rows(&mut db, "organization_policy_directories"), 1);
    assert_eq!(count_rows(&mut db, "principal_history_entries"), 1);
    assert_eq!(count_rows(&mut db, "principal_history_prefixes"), 1);
    assert_eq!(count_rows(&mut db, "principal_history_stages"), 1);
    assert_eq!(count_rows(&mut db, "principal_key_envelope_archive"), 1);
    assert!(count_rows(&mut db, "principal_history_nodes") > 0);
    for &(table, before) in &anchor_counts_before {
        assert_eq!(
            count_rows(&mut db, table),
            before,
            "org clear touched {table}"
        );
    }

    // 2. Global clear removes every row across all 7 derived tables (including orphan).
    assert_eq!(
        ph::clear_principal_policy_caches(&mut db, None).unwrap(),
        None
    );
    for table in DERIVED_TABLES {
        assert_eq!(
            count_rows(&mut db, table),
            0,
            "global clear left rows in {table}"
        );
    }
    for &(table, before) in &anchor_counts_before {
        assert_eq!(
            count_rows(&mut db, table),
            before,
            "global clear touched {table}"
        );
    }
    let cp = checkpoints::get_principal_policy_checkpoint(&mut db, "group", "group-a")
        .unwrap()
        .unwrap();
    assert!(matches!(
        cp.pin,
        checkpoints::PrincipalPolicyPin::Pinned { version: 7, .. }
    ));
}
