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
    get_signed_member_identity, list_all_principal_policy_bundles,
    load_current_and_retained_bundles, prune_superseded_principal_policy_bundles,
    retain_principal_policy_bundle, save_current_principal_policy_bundle,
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
        Err(RepoError::EquivocationDetected(_))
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
        Err(RepoError::EquivocationDetected(_))
    ));
    // Saving a tampered head matching an existing retained (is_current=0) state_hash is also rejected.
    assert!(matches!(
        save_current_principal_policy_bundle(&mut db, &bad_retained, 3, Some(2), None, &[]),
        Err(RepoError::EquivocationDetected(_))
    ));
    // Advancing past an existing current head without stored_head_version fails closed.
    let b3 = sample_policy_bundle("sh-3", "fp-3");
    assert!(matches!(
        save_current_principal_policy_bundle(&mut db, &b3, 3, None, None, &[]),
        Err(RepoError::InvalidInput(_))
    ));
    assert_eq!(list_all_principal_policy_bundles(&mut db).unwrap().len(), 2);
    assert_prune_preserves_bundle_state_hash(&mut db, &b3, &ref1);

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

fn assert_prune_preserves_bundle_state_hash(
    db: &mut NativeSqliteConnection,
    b3: &PrincipalPolicyBundle,
    ref1: &PrincipalPolicyBundleReference,
) {
    let ref_b3 = PrincipalPolicyBundleReference {
        state_hash: "sh-0".to_owned(),
        bundle_version: 3,
        bundle_state_hash: "sh-3".to_owned(),
        ..ref1.clone()
    };
    assert!(save_current_principal_policy_bundle(db, b3, 3, Some(2), None, &[ref_b3]).unwrap());
    let b4 = sample_policy_bundle("sh-4", "fp-4");
    let b5 = sample_policy_bundle("sh-5", "fp-5");
    assert!(save_current_principal_policy_bundle(db, &b4, 4, Some(3), None, &[]).unwrap());
    assert!(save_current_principal_policy_bundle(db, &b5, 5, Some(4), None, &[]).unwrap());
    retain_principal_policy_bundle(db, &sample_policy_bundle("sh-0", "fp-0"), &[]).unwrap();
    prune_superseded_principal_policy_bundles(db, "group", "grp-1", Some("sh-4")).unwrap();
    let kept: BTreeSet<String> = list_all_principal_policy_bundles(db)
        .unwrap()
        .into_iter()
        .map(|row| row.state_hash)
        .collect();
    assert!(!kept.contains("sh-0"));
    assert!(kept.contains("sh-3"));
    assert!(kept.contains("sh-4"));
    assert!(kept.contains("sh-5"));
}

/// Stores a policy of `group` with `members`, each a user and their identity.
fn store_group(db: &mut NativeSqliteConnection, group: &str, version: i64, members: &[[&str; 2]]) {
    let mut bundle = sample_policy_bundle(&format!("{group}-{version}"), "fp");
    group.clone_into(&mut bundle.principal_id);
    let entry = |[user, identity]: &[&str; 2]| {
        format!(r#"{{"userId":"{user}","identityBundleFingerprint":"{identity}"}}"#)
    };
    let entries: Vec<String> = members.iter().map(entry).collect();
    bundle.current_projection_json = format!("[{}]", entries.join(","));
    assert!(
        save_current_principal_policy_bundle(db, &bundle, version, Some(version - 1), None, &[])
            .unwrap()
    );
}

#[test]
fn the_policies_that_count_say_who_a_member_is() {
    let mut db = open_db();
    store_group(&mut db, "members", 1, &[["ann", "a1"], ["bob", "b1"]]);
    store_group(&mut db, "admins", 1, &[["ann", "a1"], ["eve", "e1"]]);
    store_group(&mut db, "others", 1, &[["ann", "a2"], ["fay", "f2"]]);
    let states = ["members-1", "admins-1", "not-held"];
    let mut named = |user: &str| get_signed_member_identity(&mut db, &states, user).unwrap();
    assert_eq!(named("ann").as_deref(), Some("a1"));
    assert_eq!(named("eve").as_deref(), Some("e1"));
    assert_eq!(named("fay"), None);

    // Two policies that differ leave nobody to believe, and an old one says nothing.
    store_group(&mut db, "admins", 2, &[["ann", "a2"]]);
    let states = ["members-1", "admins-2"];
    let mut named = |user: &str| get_signed_member_identity(&mut db, &states, user).unwrap();
    assert_eq!(named("ann"), None);
    assert_eq!(named("bob").as_deref(), Some("b1"));
    assert_eq!(named("eve"), None);
}

#[test]
fn principal_policy_stored_json_version_blocks_stale_caller_hint() {
    let mut db = open_db();
    let mut b5 = sample_policy_bundle("sh-5", "fp-5");
    b5.current_state_json = r#"{"keyFingerprint":"fp-5","version":5}"#.to_owned();
    assert!(save_current_principal_policy_bundle(&mut db, &b5, 5, None, None, &[]).unwrap());
    let b3_stale = sample_policy_bundle("sh-3-stale", "fp-3");
    assert!(
        !save_current_principal_policy_bundle(&mut db, &b3_stale, 3, Some(1), None, &[]).unwrap()
    );
    assert_eq!(
        get_current_principal_policy_bundle(&mut db, "group", "grp-1")
            .unwrap()
            .unwrap()
            .state_hash,
        "sh-5"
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
fn principal_history_entries_batch_dedup() {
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
