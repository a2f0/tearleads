#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_client::repos::org_read_model::{OrgContainerGrantRow, OrgContainerGrantSubject};
use tearleads_core::canonical::StringMap;
use tearleads_engine::seed::documents::ContinuityFolder;
use tearleads_engine::seed::roster::RosterSeedReport;
use tearleads_engine::seed::runner::SeedContinuityOnlineReport;
use tearleads_engine::seed::spec::{SeedFolderAccess, SeedFolderGrant, SeedFolderGrantSubject};
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;
use tearleads_host::targets::TargetName;

use crate::args::GlobalOptions;
use crate::cmd_seed_additions::{MemberAdditionsReport, OrderedAuthorTasks, PendingMemberTask};
use crate::cmd_seed_delegated_grants::{
    DelegatedGrantsScope, DelegatedOwnerRef, PendingDelegatedGrant,
    collect_pending_delegated_grants,
};
use crate::cmd_seed_report::{SeedRunSummary, report_seed_summary};
use crate::cmd_seed_v9::SeedV9Report;
use crate::test_support::MockIo;

#[test]
fn ordered_author_tasks_preserves_first_seen_order_and_groups_repeats() {
    let task = |text: &str| PendingMemberTask::Note {
        local_id: "loc-1".to_owned(),
        document_id: "doc-1".to_owned(),
        text: text.to_owned(),
    };
    let mut grouped = OrderedAuthorTasks::default();
    assert!(grouped.is_empty());
    for (author, line) in [
        ("rosa-reyes", "- Rosa"),
        ("carlos-reyes", "- Carlos 1"),
        ("daniel-okafor", "- Daniel"),
        ("theo-reyes", "- Theo"),
        ("carlos-reyes", "- Carlos 2"),
    ] {
        grouped.push(author, task(line));
    }
    assert_eq!(grouped.len(), 4);
    let entries: Vec<(String, usize)> = grouped
        .into_iter()
        .map(|(author, tasks)| (author, tasks.len()))
        .collect();
    assert_eq!(
        entries,
        vec![
            ("rosa-reyes".to_owned(), 1),
            ("carlos-reyes".to_owned(), 2),
            ("daniel-okafor".to_owned(), 1),
            ("theo-reyes".to_owned(), 1),
        ]
    );
}

fn empty_folder(name: &str, grants: Vec<SeedFolderGrant>) -> ContinuityFolder {
    ContinuityFolder {
        name: name.to_owned(),
        icon: None,
        favorite: false,
        grants,
        notes: Vec::new(),
        files: Vec::new(),
        calendars: Vec::new(),
        linked_documents: Vec::new(),
        primary_document: None,
        folders: Vec::new(),
    }
}

fn sample_delegated_folders() -> Vec<ContinuityFolder> {
    vec![
        empty_folder(
            "Pepper",
            vec![
                SeedFolderGrant::group("Family", SeedFolderAccess::Write),
                SeedFolderGrant {
                    subject: SeedFolderGrantSubject::Group("Neighbors".to_owned()),
                    access: SeedFolderAccess::Read,
                    granted_by: Some("daniel-okafor".to_owned()),
                },
            ],
        ),
        empty_folder(
            "Porch Workshop",
            vec![SeedFolderGrant {
                subject: SeedFolderGrantSubject::User("sam-whitfield".to_owned()),
                access: SeedFolderAccess::Write,
                granted_by: Some("daniel-okafor".to_owned()),
            }],
        ),
    ]
}

#[test]
fn collect_pending_delegated_grants_filters_existing_and_preserves_order() {
    let folders = sample_delegated_folders();
    let existing = vec![OrgContainerGrantRow {
        subject: OrgContainerGrantSubject::Group {
            id: "grp-neighbors".to_owned(),
        },
        access_level: "read".to_owned(),
        container_id: "ctr-pepper".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some("ctr-root".to_owned()),
        metadata_access_state_hash: "h".to_owned(),
        metadata_access_epoch: 1,
        metadata_document_id: None,
        sort_order: 0,
        depth: 1,
        is_builtin: false,
        created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    }];
    let mut sam = crate::cmd_seed_external_shares::tests::sample_member(1);
    sam.user_id = "u-sam".to_owned();
    let mut members = BTreeMap::new();
    let _ = members.insert("sam-whitfield".to_owned(), sam);
    let mut group_policies = StringMap::new();
    let _ = group_policies.insert(
        "Neighbors".to_owned(),
        GroupPrincipalPolicyRef {
            principal_id: "grp-neighbors".to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "h".to_owned(),
            key_fingerprint: "fp".to_owned(),
            encapsulation_public_key_b64: "pk".to_owned(),
            member_user_ids: Vec::new(),
            member_identities: StringMap::new(),
            historical_heads: Vec::new(),
        },
    );
    let mut folder_ids = StringMap::new();
    let _ = folder_ids.insert("folder/0".to_owned(), "ctr-pepper".to_owned());
    let _ = folder_ids.insert("folder/1".to_owned(), "ctr-porch".to_owned());

    let scope = DelegatedGrantsScope {
        target: TargetName::Development,
        api_origin: "http://127.0.0.1:8787",
        owner: DelegatedOwnerRef {
            user_id: "u-maya",
            signing_fp: "fp-maya",
            org_id: "org-1",
            signing_sk: &[0_u8; 32],
        },
        org_metadata_container_id: "ctr-meta",
        roster_profile_container_id: "ctr-roster",
        pre_existing_grants: &existing,
        registered_members: &members,
        group_policies_by_name: &group_policies,
        folder_ids_by_path: &folder_ids,
    };
    let mut order = Vec::new();
    let mut by_admin: BTreeMap<String, Vec<PendingDelegatedGrant>> = BTreeMap::new();
    collect_pending_delegated_grants(&folders, "", &scope, &mut order, &mut by_admin);
    assert_eq!(order, vec!["daniel-okafor".to_owned()]);
    let tasks = &by_admin["daniel-okafor"];
    // Pepper/Neighbors already exists in `existing`, so only Porch Workshop/sam-whitfield remains.
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].folder_id, "ctr-porch");
}

#[test]
fn report_seed_summary_prints_promoted_admins_and_user_grants() {
    let summary = SeedRunSummary {
        report: SeedContinuityOnlineReport {
            folders_created: 2,
            folder_notes_seeded: 2,
            grants_created: 1,
            user_grants_created: 2,
            roster: Some(RosterSeedReport {
                members: 3,
                groups: 1,
                admins_promoted: 1,
                ..RosterSeedReport::default()
            }),
            ..SeedContinuityOnlineReport::default()
        },
        v9: SeedV9Report::default(),
        additions: MemberAdditionsReport {
            note_additions: 1,
            file_edits: 0,
            moved_docs: 0,
        },
        root_docs_total: 4,
    };
    let mut io = MockIo::new();
    report_seed_summary(&GlobalOptions::default(), &summary, &mut io).unwrap();
    let joined = String::from_utf8(io.stdout).unwrap();
    assert!(joined.contains("Seeded 3 roster members in 1 group (1 member promoted to admin)."));
    assert!(joined.contains("1 new group grant, 2 new user grants"));
}

#[test]
fn ordered_org_group_ids_always_places_admins_group_first() {
    use tearleads_engine::admin::policy_types::{
        OrganizationAuthorityDescriptor, PrincipalHeadRef,
    };

    use crate::online_sync_policy::ordered_org_group_ids;

    let head = |id: &str| PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: id.to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: "a".repeat(64),
        key_fingerprint: "b".repeat(64),
    };
    let desc = OrganizationAuthorityDescriptor {
        organization_id: "org-1".to_owned(),
        admin_group_id: "grp-admins".to_owned(),
        member_group_id: "grp-members".to_owned(),
        group_heads: vec![head("grp-family"), head("grp-members"), head("grp-admins")],
    };
    assert_eq!(
        ordered_org_group_ids(&desc),
        vec![
            "grp-admins".to_owned(),
            "grp-family".to_owned(),
            "grp-members".to_owned(),
        ]
    );
}

fn sample_org_and_admins_bundles(
    admins_hash: &str,
    admins_fp: &str,
) -> (serde_json::Value, serde_json::Value) {
    use serde_json::json;
    use tearleads_engine::admin::policy_types::{
        OrganizationAuthorityDescriptor, PrincipalHeadRef, encode_organization_authority_descriptor,
    };

    let desc = OrganizationAuthorityDescriptor {
        organization_id: "org-1".to_owned(),
        admin_group_id: "grp-admins".to_owned(),
        member_group_id: "grp-members".to_owned(),
        group_heads: vec![
            PrincipalHeadRef {
                principal_type: "group".to_owned(),
                principal_id: "grp-admins".to_owned(),
                version: 2,
                key_epoch: 1,
                state_hash: admins_hash.to_owned(),
                key_fingerprint: admins_fp.to_owned(),
            },
            PrincipalHeadRef {
                principal_type: "group".to_owned(),
                principal_id: "grp-members".to_owned(),
                version: 1,
                key_epoch: 1,
                state_hash: "6".repeat(64),
                key_fingerprint: "7".repeat(64),
            },
        ],
    };
    let payload_ct = encode_organization_authority_descriptor(&desc).unwrap();
    let org_bundle = json!({
        "previousStates": [],
        "currentState": {
            "principalType": "organization",
            "principalId": "org-1",
            "version": 2,
            "keyEpoch": 1,
            "stateHash": "3".repeat(64),
            "keyFingerprint": "4".repeat(64),
            "signerUserId": "u-founder"
        },
        "currentPayload": { "ciphertext": payload_ct }
    });
    let admins_bundle = json!({
        "previousStates": [{
            "state": {
                "principalType": "group",
                "principalId": "grp-admins",
                "version": 1,
                "keyEpoch": 1,
                "stateHash": "5".repeat(64),
                "keyFingerprint": admins_fp,
                "signerUserId": "u-founder"
            },
            "projection": [{ "userId": "u-founder", "role": "admin" }]
        }],
        "currentState": {
            "principalType": "group",
            "principalId": "grp-admins",
            "version": 2,
            "keyEpoch": 1,
            "stateHash": admins_hash,
            "keyFingerprint": admins_fp,
            "signerUserId": "u-founder"
        },
        "currentProjection": [
            { "userId": "u-founder", "role": "admin" },
            { "userId": "u-dan", "role": "admin" }
        ]
    });
    (org_bundle, admins_bundle)
}

fn single_state_admins_bundle(
    version: u64,
    state_hash: &str,
    admins_fp: &str,
    signer: &str,
) -> serde_json::Value {
    serde_json::json!({
        "previousStates": [],
        "currentState": {
            "principalType": "group",
            "principalId": "grp-admins",
            "version": version,
            "keyEpoch": 1,
            "stateHash": state_hash,
            "keyFingerprint": admins_fp,
            "signerUserId": signer
        },
        "currentProjection": [{ "userId": signer, "role": "admin" }]
    })
}

#[test]
fn verified_org_admins_for_group_checks_directory_head_and_founder() {
    use crate::online_sync_keys::CliSyncSession;
    use crate::online_sync_policy::verified_org_admins_for_group;

    let admins_hash = "1".repeat(64);
    let admins_fp = "2".repeat(64);
    let (org_bundle, valid_admins_bundle) = sample_org_and_admins_bundles(&admins_hash, &admins_fp);

    let mut session = CliSyncSession::empty_for_test();
    session
        .verified_policy_bundles
        .insert(("organization".to_owned(), "org-1".to_owned()), org_bundle);
    session.verified_policy_bundles.insert(
        ("group".to_owned(), "grp-admins".to_owned()),
        valid_admins_bundle,
    );

    assert!(
        verified_org_admins_for_group(&session, "org-1", "group", "grp-admins")
            .unwrap()
            .is_none()
    );
    assert!(
        verified_org_admins_for_group(&session, "org-1", "group", "grp-family")
            .unwrap()
            .is_some()
    );

    let bad_hash = "f".repeat(64);
    let invalid_cases = [
        (
            single_state_admins_bundle(2, &admins_hash, &admins_fp, "u-eve"),
            "was not founded by the organization's founder",
        ),
        (
            single_state_admins_bundle(2, &bad_hash, &admins_fp, "u-founder"),
            "does not hold directory head version 2",
        ),
        (
            single_state_admins_bundle(1, &admins_hash, &admins_fp, "u-founder"),
            "does not hold directory head version 2",
        ),
    ];
    for (bundle, expected_msg) in invalid_cases {
        session
            .verified_policy_bundles
            .insert(("group".to_owned(), "grp-admins".to_owned()), bundle);
        let err = verified_org_admins_for_group(&session, "org-1", "group", "grp-family")
            .unwrap_err()
            .to_string();
        assert!(err.contains(expected_msg), "unexpected error: {err}");
    }
}
