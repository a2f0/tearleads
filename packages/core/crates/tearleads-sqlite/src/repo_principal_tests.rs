#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use tearleads_client::repos::RepoError;
use tearleads_client::repos::principal_history::{
    COMPLETED_STAGE_LIMIT, PrincipalHistoryEntry, PrincipalHistoryPrefix,
    PrincipalHistoryProofNode, PrincipalHistoryRootDelta, PrincipalHistoryStage,
    PrincipalKeyEnvelopeArchiveRow, clear_org_principal_history_and_archive,
    discard_principal_history_prefix, discard_principal_history_stage,
    find_newest_archived_envelopes_by_fingerprint, get_principal_history_prefix,
    get_principal_history_stage, read_principal_history_entries,
    read_principal_history_proof_nodes, reclaim_principal_history_nodes,
    save_principal_history_prefix, save_principal_history_stage,
    select_key_envelope_candidates_for_fingerprint, upsert_principal_key_envelope_archive,
    write_principal_history_entries, write_principal_history_nodes,
};
use tearleads_client::repos::principal_policy::{
    PrincipalMutationJournalRow, PrincipalPolicyBundle, PrincipalPolicyBundleReference,
    claim_principal_mutation_journal, clear_principal_mutation_journal,
    delete_principal_policy_caches_by_ids, delete_principal_policy_caches_for_principals,
    find_indexed_bundle_heads, get_current_principal_policy_bundle, get_principal_mutation_journal,
    list_all_principal_policy_bundles, load_current_and_retained_bundles,
    retain_principal_policy_bundle, save_current_principal_policy_bundle,
};
use tearleads_client::repos::verified_manifests::{
    KEK_LEVEL_OBJECT_KIND, VerifiedAccessManifestBundle, delete_manifest_bundles_for_organization,
    drop_held_manifest_bundles_matching_digest, drop_manifest_bundles_by_hashes,
    list_object_manifest_bundles, list_org_kek_level_headers, list_recent_org_manifest_bundles,
    write_verified_manifest_bundles_with_cap,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn sample_policy_bundle(state_hash: &str, key_fp: &str) -> PrincipalPolicyBundle {
    PrincipalPolicyBundle {
        principal_type: "group".to_owned(),
        principal_id: "grp-1".to_owned(),
        state_hash: state_hash.to_owned(),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: format!(r#"{{"keyFingerprint":"{key_fp}"}}"#),
        current_payload_json: "{}".to_owned(),
        current_projection_json: "{}".to_owned(),
        current_grants_json: "[]".to_owned(),
        current_member_envelopes_json: format!(r#"{{"env":"{state_hash}"}}"#),
        previous_states_json: "[]".to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    }
}

#[test]
fn principal_policy_bundles_references_and_mutation_journal() {
    let mut db = open_db();
    let b1 = sample_policy_bundle("sh-1", "fp-1");
    let ref1 = PrincipalPolicyBundleReference {
        principal_type: "group".to_owned(),
        principal_id: "grp-1".to_owned(),
        version: 1,
        state_hash: "sh-1".to_owned(),
        key_epoch: 1,
        key_fingerprint: "fp-1".to_owned(),
        bundle_version: 1,
        bundle_state_hash: "sh-1".to_owned(),
    };
    assert!(
        save_current_principal_policy_bundle(
            &mut db,
            &b1,
            1,
            None,
            None,
            std::slice::from_ref(&ref1),
        )
        .unwrap()
    );

    // Checkpoint equivocation rejected; older version is a no-op.
    let b1_fork = sample_policy_bundle("sh-1-fork", "fp-1");
    assert!(matches!(
        save_current_principal_policy_bundle(&mut db, &b1_fork, 1, Some(1), Some((1, "sh-1")), &[]),
        Err(RepoError::EquivocationDetected { .. })
    ));
    assert!(
        !save_current_principal_policy_bundle(&mut db, &b1_fork, 1, Some(2), None, &[]).unwrap()
    );

    // Advance to v2 -> retires v1 (is_current = 0).
    let b2 = sample_policy_bundle("sh-2", "fp-2");
    let ref1_in_b2 = PrincipalPolicyBundleReference {
        bundle_version: 2,
        bundle_state_hash: "sh-2".to_owned(),
        ..ref1.clone()
    };
    assert!(
        save_current_principal_policy_bundle(&mut db, &b2, 2, Some(1), None, &[ref1_in_b2])
            .unwrap()
    );
    let cur = get_current_principal_policy_bundle(&mut db, "group", "grp-1")
        .unwrap()
        .unwrap();
    assert_eq!(cur.state_hash, "sh-2");
    assert_eq!(
        load_current_and_retained_bundles(&mut db, "group", "grp-1", "sh-1")
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        find_indexed_bundle_heads(&mut db, "group", "grp-1", 1, "sh-1", 1, "fp-1").unwrap(),
        vec![("sh-2".to_owned(), 2), ("sh-1".to_owned(), 1)]
    );

    // Retaining conflicting content at existing state_hash triggers EquivocationDetected.
    let mut bad_retained = b1.clone();
    bad_retained.current_payload_json = r#"{"tampered":true}"#.to_owned();
    assert!(matches!(
        retain_principal_policy_bundle(&mut db, &bad_retained, &[]),
        Err(RepoError::EquivocationDetected { .. })
    ));
    // Saving a tampered head matching an existing retained (is_current=0) state_hash is also rejected.
    assert!(matches!(
        save_current_principal_policy_bundle(&mut db, &bad_retained, 3, Some(2), None, &[]),
        Err(RepoError::EquivocationDetected { .. })
    ));
    // Advancing past an existing current head without stored_head_version fails closed.
    let b3 = sample_policy_bundle("sh-3", "fp-3");
    assert!(matches!(
        save_current_principal_policy_bundle(&mut db, &b3, 3, None, None, &[]),
        Err(RepoError::InvalidInput(_))
    ));
    assert_eq!(list_all_principal_policy_bundles(&mut db).unwrap().len(), 2);

    delete_principal_policy_caches_by_ids(&mut db, "group", &["grp-1".to_owned()]).unwrap();
    assert_eq!(
        list_all_principal_policy_bundles(&mut db).unwrap(),
        Vec::new()
    );
    assert!(save_current_principal_policy_bundle(&mut db, &b2, 2, None, None, &[]).unwrap());
    delete_principal_policy_caches_for_principals(
        &mut db,
        &[("group".to_owned(), "grp-1".to_owned())],
    )
    .unwrap();
    assert_eq!(
        list_all_principal_policy_bundles(&mut db).unwrap(),
        Vec::new()
    );
}

#[test]
fn principal_mutation_journal_claim_and_cas_clear() {
    let mut db = open_db();
    let j = PrincipalMutationJournalRow {
        scope_id: "group:grp-1".to_owned(),
        organization_id: "org-1".to_owned(),
        identity_bundle_format: 1,
        serialized_request: r#"{"op":"add"}"#.to_owned(),
        signature: "sig-a".to_owned(),
    };
    claim_principal_mutation_journal(&mut db, &j).unwrap();
    assert!(matches!(
        claim_principal_mutation_journal(&mut db, &j),
        Err(RepoError::Conflict(_))
    ));
    assert_eq!(
        get_principal_mutation_journal(&mut db, "group:grp-1").unwrap(),
        Some(j.clone())
    );
    let mut wrong_sig = j.clone();
    wrong_sig.signature = "sig-wrong".to_owned();
    assert!(!clear_principal_mutation_journal(&mut db, &wrong_sig).unwrap());
    assert!(clear_principal_mutation_journal(&mut db, &j).unwrap());
}

#[test]
fn principal_history_merkle_refcounts_stages_and_expression_index_archive() {
    let mut db = open_db();
    let scope = "org:org-1";
    let org = "org-1";

    // Entries batch upsert with last-wins dedup.
    write_principal_history_entries(
        &mut db,
        &[
            PrincipalHistoryEntry {
                scope_id: scope.to_owned(),
                organization_id: org.to_owned(),
                leaf_hash: "leaf-1".to_owned(),
                identity_bundle_format: 1,
                entry_json: r#"{"v":1}"#.to_owned(),
            },
            PrincipalHistoryEntry {
                scope_id: scope.to_owned(),
                organization_id: org.to_owned(),
                leaf_hash: "leaf-1".to_owned(),
                identity_bundle_format: 1,
                entry_json: r#"{"v":2}"#.to_owned(),
            },
        ],
    )
    .unwrap();
    let entries = read_principal_history_entries(&mut db, scope, &["leaf-1".to_owned()]).unwrap();
    assert_eq!(entries.get("leaf-1").unwrap().entry_json, r#"{"v":2}"#);
}

#[test]
fn principal_history_merkle_refcounts_and_org_move_reclaim() {
    let mut db = open_db();
    let scope = "org:org-1";
    let org = "org-1";
    // Proof nodes + root delta -> child placeholders are hidden from proof reads.
    write_principal_history_nodes(
        &mut db,
        scope,
        org,
        &[
            PrincipalHistoryProofNode {
                hash: "root-a".to_owned(),
                left_hash: "mid-a".to_owned(),
                right_hash: "leaf-r".to_owned(),
            },
            PrincipalHistoryProofNode {
                hash: "mid-a".to_owned(),
                left_hash: "leaf-l1".to_owned(),
                right_hash: "leaf-l2".to_owned(),
            },
        ],
        &[PrincipalHistoryRootDelta {
            hash: "root-a".to_owned(),
            delta: 0,
        }],
    )
    .unwrap();
    let proof_map = read_principal_history_proof_nodes(
        &mut db,
        scope,
        &[
            "root-a".to_owned(),
            "mid-a".to_owned(),
            "leaf-l1".to_owned(),
        ],
    )
    .unwrap();
    assert!(proof_map.contains_key("root-a"));
    assert!(proof_map.contains_key("mid-a"));
    assert!(!proof_map.contains_key("leaf-l1"));

    // Save prefix pinning root-a -> protects root-a and mid-a from reclaim.
    let prefix_v2 = PrincipalHistoryPrefix {
        scope_id: scope.to_owned(),
        organization_id: org.to_owned(),
        version: 2,
        identity_bundle_format: 1,
        head_json: "{}".to_owned(),
        current_json: r#"{"currentState":{"keyFingerprint":"fp-shared"}}"#.to_owned(),
        progress: "p-v2".to_owned(),
        root_hash: Some("root-a".to_owned()),
    };
    assert!(save_principal_history_prefix(&mut db, &prefix_v2, false).unwrap());
    assert_eq!(
        reclaim_principal_history_nodes(&mut db, scope, org).unwrap(),
        0
    );
    // Monotonicity: older version refused; identical version preserves stored progress.
    let mut older = prefix_v2.clone();
    older.version = 1;
    assert!(!save_principal_history_prefix(&mut db, &older, false).unwrap());
    let mut same_new_prog = prefix_v2.clone();
    same_new_prog.progress = "p-other".to_owned();
    assert!(save_principal_history_prefix(&mut db, &same_new_prog, false).unwrap());
    assert_eq!(
        get_principal_history_prefix(&mut db, scope)
            .unwrap()
            .unwrap()
            .progress,
        "p-v2"
    );

    // Re-saving prefix with a changed organization_id releases the old org's root.
    let mut moved_prefix = prefix_v2;
    moved_prefix.organization_id = "org-2".to_owned();
    moved_prefix.version = 3;
    moved_prefix.root_hash = None;
    assert!(save_principal_history_prefix(&mut db, &moved_prefix, false).unwrap());
    assert!(
        read_principal_history_proof_nodes(
            &mut db,
            scope,
            &["root-a".to_owned(), "mid-a".to_owned()]
        )
        .unwrap()
        .is_empty()
    );
    assert!(discard_principal_history_prefix(&mut db, scope, "p-v2").unwrap());
}

#[test]
fn principal_history_stages_retention_and_expression_index_archive() {
    let mut db = open_db();
    let scope = "org:org-1";
    let org = "org-1";
    let prefix_v2 = PrincipalHistoryPrefix {
        scope_id: scope.to_owned(),
        organization_id: org.to_owned(),
        version: 2,
        identity_bundle_format: 1,
        head_json: "{}".to_owned(),
        current_json: r#"{"currentState":{"keyFingerprint":"fp-shared"}}"#.to_owned(),
        progress: "p-v2".to_owned(),
        root_hash: None,
    };
    assert!(save_principal_history_prefix(&mut db, &prefix_v2, false).unwrap());

    for i in 0..=COMPLETED_STAGE_LIMIT {
        let stage = PrincipalHistoryStage {
            id: format!("stg-{i}"),
            organization_id: org.to_owned(),
            scope_id: scope.to_owned(),
            identity_bundle_format: 1,
            current_json: r#"{"currentState":{"keyFingerprint":"fp-shared"}}"#.to_owned(),
            after_version: 5 + i64::try_from(i).unwrap(),
            complete: true,
            touched_at: 100 + i64::try_from(i).unwrap(),
            progress: format!("sp-{i}"),
            root_hash: None,
        };
        save_principal_history_stage(&mut db, &stage, None).unwrap();
    }
    assert!(
        get_principal_history_stage(&mut db, "stg-0")
            .unwrap()
            .is_none()
    );
    let latest_id = format!("stg-{COMPLETED_STAGE_LIMIT}");
    let latest = get_principal_history_stage(&mut db, &latest_id)
        .unwrap()
        .unwrap();
    assert!(matches!(
        save_principal_history_stage(&mut db, &latest, Some("wrong-progress")),
        Err(RepoError::Conflict(_))
    ));

    upsert_principal_key_envelope_archive(
        &mut db,
        &[PrincipalKeyEnvelopeArchiveRow {
            organization_id: org.to_owned(),
            principal_type: "organization".to_owned(),
            principal_id: org.to_owned(),
            key_fingerprint: "fp-shared".to_owned(),
            version: 3,
            envelopes_json: r#"["env-v3"]"#.to_owned(),
        }],
    )
    .unwrap();
    upsert_principal_key_envelope_archive(
        &mut db,
        &[PrincipalKeyEnvelopeArchiveRow {
            organization_id: org.to_owned(),
            principal_type: "organization".to_owned(),
            principal_id: org.to_owned(),
            key_fingerprint: "fp-shared".to_owned(),
            version: 1,
            envelopes_json: r#"["stale"]"#.to_owned(),
        }],
    )
    .unwrap();
    assert_eq!(
        find_newest_archived_envelopes_by_fingerprint(&mut db, "fp-shared")
            .unwrap()
            .unwrap()
            .version,
        3
    );
    let bundle = sample_policy_bundle("sh-shared", "fp-shared");
    assert!(save_current_principal_policy_bundle(&mut db, &bundle, 1, None, None, &[]).unwrap());
    let candidates = select_key_envelope_candidates_for_fingerprint(&mut db, "fp-shared").unwrap();
    let sources: BTreeSet<&str> = candidates.iter().map(|c| c.source).collect();
    assert!(sources.contains("archive"));
    assert!(sources.contains("policy_bundle"));
    assert!(sources.contains("history_prefix"));
    assert!(sources.contains("history_stage"));

    assert!(discard_principal_history_stage(&mut db, &latest_id, &latest.progress).unwrap());
    clear_org_principal_history_and_archive(&mut db, org).unwrap();
    assert!(
        find_newest_archived_envelopes_by_fingerprint(&mut db, "fp-shared")
            .unwrap()
            .is_none()
    );
}

fn sample_manifest(
    hash: &str,
    kind: &str,
    obj_id: &str,
    epoch: i64,
    digest: &str,
) -> VerifiedAccessManifestBundle {
    VerifiedAccessManifestBundle {
        manifest_hash: hash.to_owned(),
        organization_id: "org-1".to_owned(),
        object_kind: kind.to_owned(),
        object_id: obj_id.to_owned(),
        epoch,
        bundle_json: format!(r#"{{"h":"{hash}"}}"#),
        bundle_digest: digest.to_owned(),
        verified_at: "2026-04-01T00:00:00Z".to_owned(),
    }
}

#[test]
fn verified_manifest_bundles_touch_first_kek_supersede_lru_and_cas_drop() {
    let mut db = open_db();
    let m1 = sample_manifest("mh-1", "document", "doc-1", 1, "dig-1");
    let m2 = sample_manifest("mh-2", "document", "doc-2", 1, "dig-2");
    write_verified_manifest_bundles_with_cap(
        &mut db,
        std::slice::from_ref(&m1),
        "2026-04-01T00:00:01Z",
        2,
    )
    .unwrap();
    write_verified_manifest_bundles_with_cap(&mut db, &[m2], "2026-04-01T00:00:02Z", 2).unwrap();

    // Touch m1 with identical digest -> bumps verified_at to T00:00:03 so m2 becomes LRU!
    let mut m1_touch = m1.clone();
    m1_touch.bundle_json = r#"{"ignored_on_touch":true}"#.to_owned();
    write_verified_manifest_bundles_with_cap(&mut db, &[m1_touch], "2026-04-01T00:00:03Z", 2)
        .unwrap();
    let stored_m1 =
        &list_object_manifest_bundles(&mut db, "org-1", "document", "doc-1", 10).unwrap()[0];
    assert_eq!(stored_m1.bundle_json, r#"{"h":"mh-1"}"#);
    assert_eq!(stored_m1.verified_at, "2026-04-01T00:00:03Z");

    // Inserting m3 with cap=2 evicts m2 (LRU), retaining m1 and m3.
    let m3 = sample_manifest("mh-3", "document", "doc-3", 2, "dig-3");
    write_verified_manifest_bundles_with_cap(&mut db, &[m3], "2026-04-01T00:00:04Z", 2).unwrap();
    let recent =
        list_recent_org_manifest_bundles(&mut db, "org-1", &BTreeSet::new(), 10, 0).unwrap();
    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0].manifest_hash, "mh-3");
    assert_eq!(recent[1].manifest_hash, "mh-1");

    // KEK-level bundles supersede older KEK-level bundles both across calls and within one batch.
    let k1 = sample_manifest("kek-1", KEK_LEVEL_OBJECT_KIND, "ctr-1", 1, "kd-1");
    let k2 = sample_manifest("kek-2", KEK_LEVEL_OBJECT_KIND, "ctr-1", 2, "kd-2");
    let k3 = sample_manifest("kek-3", KEK_LEVEL_OBJECT_KIND, "ctr-1", 3, "kd-3");
    write_verified_manifest_bundles_with_cap(&mut db, &[k1], "2026-04-01T00:00:05Z", 10).unwrap();
    write_verified_manifest_bundles_with_cap(&mut db, &[k2, k3], "2026-04-01T00:00:06Z", 10)
        .unwrap();
    let keks = list_org_kek_level_headers(&mut db, "org-1").unwrap();
    assert_eq!(keks.len(), 1);
    assert_eq!(keks[0].manifest_hash, "kek-3");

    // CAS drop only deletes on matching digest.
    assert_eq!(
        drop_held_manifest_bundles_matching_digest(
            &mut db,
            &[("mh-1".to_owned(), "wrong-dig".to_owned())],
        )
        .unwrap(),
        0
    );
    assert_eq!(
        drop_held_manifest_bundles_matching_digest(
            &mut db,
            &[("mh-1".to_owned(), "dig-1".to_owned())],
        )
        .unwrap(),
        1
    );
    assert_eq!(
        drop_manifest_bundles_by_hashes(&mut db, &["mh-3".to_owned()]).unwrap(),
        1
    );
    assert_eq!(
        delete_manifest_bundles_for_organization(&mut db, "org-1").unwrap(),
        1
    );
}
