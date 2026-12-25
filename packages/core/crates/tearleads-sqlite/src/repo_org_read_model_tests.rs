#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use crate::repo_org_tests::sample_provisioning_attempt;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::group_names::{
    StoredGroupName, UnreadGroupName, list_group_names, list_unread_group_names, save_group_name,
};
use tearleads_client::repos::org_ops::{
    get_org_provisioning_attempt_by_organization_id, upsert_org_provisioning_attempt,
};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, ApplyOrgReadModelOutcome, OrgContainerGrantRow,
    OrgContainerGrantSubject, OrgDirectoryUserRow, OrgDirectoryUserStatus, OrgGroupMemberRole,
    OrgGroupMemberRow, OrgGroupRow, OrgGroupVerifiedState, OrgPresentationProjection,
    OrgReadModelMode, OrgReadModelStateRow, ReplacedGroupMembership, apply_org_read_model_response,
    clear_org_presentation_denial, has_org_presentation_denial, load_applied_org_read_model_cursor,
    load_org_container_grants, load_org_directory_users, load_org_group_members, load_org_groups,
    load_org_profile_document_ids, load_org_read_model_state, purge_org_access_projection,
    record_org_presentation_denials,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn dir_user(org_id: &str, user_id: &str, status: OrgDirectoryUserStatus) -> OrgDirectoryUserRow {
    OrgDirectoryUserRow {
        organization_id: org_id.to_owned(),
        user_id: user_id.to_owned(),
        sort_order: 0,
        signing_key_fingerprint: format!("sig-{user_id}"),
        encapsulation_key_fingerprint: format!("enc-{user_id}"),
        is_personal_organization_owner: false,
        created_at: "2026-04-01T00:00:00Z".to_owned(),
        status,
        profile_document_id: None,
        joined_at: "2026-04-01T00:00:00Z".to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
        disabled_at: None,
        disabled_by_user_id: None,
        leave_request: None,
        two_factor_required: false,
        user_key_epoch: None,
    }
}

fn group_member(
    org_id: &str,
    group_id: &str,
    user_id: &str,
    role: OrgGroupMemberRole,
    sh: &str,
) -> OrgGroupMemberRow {
    OrgGroupMemberRow {
        organization_id: org_id.to_owned(),
        group_id: group_id.to_owned(),
        user_id: user_id.to_owned(),
        sort_order: 0,
        state_hash: sh.to_owned(),
        role,
    }
}

fn sample_groups(org_id: &str) -> Vec<OrgGroupRow> {
    vec![
        OrgGroupRow {
            organization_id: org_id.to_owned(),
            group_id: "grp-members".to_owned(),
            sort_order: 0,
            name: "Members".to_owned(),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            is_builtin: true,
            verified_state: Some(OrgGroupVerifiedState {
                state_hash: "sh-mem-1".to_owned(),
                state_version: 1,
                key_epoch: 1,
                key_fingerprint: "fp-m1".to_owned(),
                member_count: 2,
            }),
            members_state_hash: None,
        },
        OrgGroupRow {
            organization_id: org_id.to_owned(),
            group_id: "grp-eng".to_owned(),
            sort_order: 1,
            name: "Engineering".to_owned(),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            is_builtin: false,
            verified_state: Some(OrgGroupVerifiedState {
                state_hash: "sh-eng-1".to_owned(),
                state_version: 1,
                key_epoch: 1,
                key_fingerprint: "fp-e1".to_owned(),
                member_count: 1,
            }),
            members_state_hash: None,
        },
    ]
}

pub(crate) fn sample_read_model_snapshot(org_id: &str) -> ApplyOrgReadModelInput {
    let state_v1 = OrgReadModelStateRow {
        organization_id: org_id.to_owned(),
        cursor: "cur-1".to_owned(),
        profile_document_id: Some("doc-prof-1".to_owned()),
        member_group_id: "grp-members".to_owned(),
        member_group_state_hash: "sh-mem-1".to_owned(),
        organization_state_hash: "sh-org-1".to_owned(),
        organization_state_version: 1,
        organization_key_epoch: 1,
        organization_key_fingerprint: "fp-org-1".to_owned(),
        organization_member_count: 2,
        updated_at: "2026-04-01T00:00:01Z".to_owned(),
    };
    ApplyOrgReadModelInput {
        organization_id: org_id.to_owned(),
        requester_user_id: "alice".to_owned(),
        is_org_admin: true,
        requested_cursor: None,
        mode: OrgReadModelMode::Snapshot,
        state: state_v1,
        directory_users: Some(vec![
            dir_user(org_id, "alice", OrgDirectoryUserStatus::Active),
            dir_user(org_id, "bob", OrgDirectoryUserStatus::Active),
        ]),
        groups: Some(sample_groups(org_id)),
        replaced_memberships: vec![
            ReplacedGroupMembership {
                group_id: "grp-members".to_owned(),
                state_hash: "sh-mem-1".to_owned(),
                members: vec![
                    group_member(
                        org_id,
                        "grp-members",
                        "alice",
                        OrgGroupMemberRole::Admin,
                        "sh-mem-1",
                    ),
                    group_member(
                        org_id,
                        "grp-members",
                        "bob",
                        OrgGroupMemberRole::Member,
                        "sh-mem-1",
                    ),
                ],
            },
            ReplacedGroupMembership {
                group_id: "grp-eng".to_owned(),
                state_hash: "sh-eng-1".to_owned(),
                members: vec![group_member(
                    org_id,
                    "grp-eng",
                    "alice",
                    OrgGroupMemberRole::Admin,
                    "sh-eng-1",
                )],
            },
        ],
        deleted_group_ids: Vec::new(),
        grants: Some(vec![OrgContainerGrantRow {
            organization_id: org_id.to_owned(),
            container_id: "ctr-1".to_owned(),
            subject: OrgContainerGrantSubject::User {
                id: "alice".to_owned(),
                signing_key_fingerprint: Some("sig-alice".to_owned()),
            },
            sort_order: 0,
            access_level: "admin".to_owned(),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            depth: 0,
            is_builtin: false,
            metadata_access_epoch: 1,
            metadata_access_state_hash: "msh-1".to_owned(),
            metadata_document_id: None,
            parent_id: None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        }]),
    }
}

#[test]
fn org_read_model_snapshot_and_display_names() {
    let mut db = open_db();
    let org_id = "org-1";
    record_org_presentation_denials(
        &mut db,
        org_id,
        "alice",
        &[OrgPresentationProjection::ReadModel],
        "2026-04-01T00:00:00Z",
    )
    .unwrap();
    let snap_in = sample_read_model_snapshot(org_id);

    assert_eq!(
        apply_org_read_model_response(&mut db, &snap_in).unwrap(),
        ApplyOrgReadModelOutcome::Applied
    );
    assert!(
        !has_org_presentation_denial(
            &mut db,
            org_id,
            "alice",
            OrgPresentationProjection::ReadModel
        )
        .unwrap()
    );
    assert_eq!(
        load_applied_org_read_model_cursor(&mut db, org_id, "alice").unwrap(),
        Some("cur-1".to_owned())
    );
    assert_eq!(
        load_org_profile_document_ids(&mut db)
            .unwrap()
            .get(org_id)
            .map(String::as_str),
        Some("doc-prof-1")
    );
    assert_eq!(load_org_directory_users(&mut db, org_id).unwrap().len(), 2);
    assert_eq!(
        load_org_group_members(&mut db, org_id, Some("grp-eng"))
            .unwrap()
            .len(),
        1
    );
    assert_eq!(load_org_container_grants(&mut db, org_id).unwrap().len(), 1);

    assert_eq!(list_group_names(&mut db, org_id).unwrap(), []);
    let engineers = name_of("grp-eng", "sh-eng-1");
    let unread = |db: &mut _| list_unread_group_names(db, org_id).unwrap();
    assert_eq!(
        unread(&mut db),
        std::slice::from_ref(&engineers),
        "not Admins"
    );
    // A name out of an older state is kept, and the current one is still to be read.
    let older = name_of("grp-eng", "sh-eng-0");
    save_group_name(&mut db, org_id, &older, Some("Engineers")).unwrap();
    assert_eq!(unread(&mut db), std::slice::from_ref(&engineers));
    for name in [Some("Core Eng"), None] {
        save_group_name(&mut db, org_id, &engineers, name).unwrap();
        let stored = StoredGroupName {
            group_id: "grp-eng".to_owned(),
            state_hash: "sh-eng-1".to_owned(),
            name: name.map(str::to_owned),
        };
        assert_eq!(list_group_names(&mut db, org_id).unwrap(), [stored]);
        assert_eq!(unread(&mut db), [], "{name:?}");
    }
    save_group_name(&mut db, "org-other", &engineers, Some("Theirs")).unwrap();
    // Snapshot missing a required lane fails with InvalidInput.
    let mut incomplete_snap = sample_read_model_snapshot("org-incomplete");
    incomplete_snap.grants = None;
    assert!(matches!(
        apply_org_read_model_response(&mut db, &incomplete_snap),
        Err(RepoError::InvalidInput(_))
    ));
    record_org_presentation_denials(
        &mut db,
        org_id,
        "alice",
        &[OrgPresentationProjection::Usage],
        "t1",
    )
    .unwrap();
    assert!(
        clear_org_presentation_denial(&mut db, org_id, "alice", OrgPresentationProjection::Usage)
            .unwrap()
    );
}

#[test]
fn org_read_model_apply_clears_ordinary_provisioning_attempts_only() {
    let mut db = open_db();
    let has = |db: &mut NativeSqliteConnection, user: &str, org: &str| {
        get_org_provisioning_attempt_by_organization_id(db, user, org)
            .unwrap()
            .is_some()
    };
    let seed = |db: &mut NativeSqliteConnection,
                key: &str,
                user: &str,
                org: &str,
                intent: Option<&str>| {
        let row = sample_provisioning_attempt(key, user, org, "root-rm", r#"{"ok":true}"#, intent);
        let _ = upsert_org_provisioning_attempt(db, &row).unwrap();
    };

    seed(
        &mut db,
        "org-rm-clear",
        "alice",
        "org-rm-clear",
        Some("intent-rm"),
    );
    let mut bad_snap = sample_read_model_snapshot("org-rm-clear");
    bad_snap.grants = None;
    assert!(apply_org_read_model_response(&mut db, &bad_snap).is_err());
    assert!(has(&mut db, "alice", "org-rm-clear"));

    let clear_snap = sample_read_model_snapshot("org-rm-clear");
    assert_eq!(
        apply_org_read_model_response(&mut db, &clear_snap).unwrap(),
        ApplyOrgReadModelOutcome::Applied
    );
    assert!(!has(&mut db, "alice", "org-rm-clear"));

    seed(
        &mut db,
        "org-rm-clear-bob",
        "bob",
        "org-rm-clear",
        Some("intent-rm-bob"),
    );
    let mut bob_same = sample_read_model_snapshot("org-rm-clear");
    bob_same.requester_user_id = "bob".to_owned();
    assert_eq!(
        apply_org_read_model_response(&mut db, &bob_same).unwrap(),
        ApplyOrgReadModelOutcome::AlreadyApplied
    );
    assert!(!has(&mut db, "bob", "org-rm-clear"));

    seed(&mut db, "org-purged-rm", "alice", "org-rm-rep", None);
    let rep_snap = sample_read_model_snapshot("org-rm-rep");
    assert_eq!(
        apply_org_read_model_response(&mut db, &rep_snap).unwrap(),
        ApplyOrgReadModelOutcome::Applied
    );
    assert!(has(&mut db, "alice", "org-rm-rep"));
}

fn name_of(group_id: &str, state_hash: &str) -> UnreadGroupName {
    UnreadGroupName {
        group_id: group_id.to_owned(),
        state_hash: state_hash.to_owned(),
    }
}

fn name_engineers(db: &mut NativeSqliteConnection, organizations: [&str; 2]) {
    let engineers = name_of("grp-eng", "sh-eng-1");
    for organization in organizations {
        save_group_name(db, organization, &engineers, Some("Engineers")).unwrap();
    }
}

#[test]
fn org_read_model_delta_bindings_and_purge_cascade() {
    let mut db = open_db();
    let org_id = "org-1";
    let snap_in = sample_read_model_snapshot(org_id);
    let state_v1 = snap_in.state.clone();
    assert_eq!(
        apply_org_read_model_response(&mut db, &snap_in).unwrap(),
        ApplyOrgReadModelOutcome::Applied
    );

    // Second requester ("bob") applying the same cursor gets AlreadyApplied and joins requesters.
    let bob_same = ApplyOrgReadModelInput {
        requester_user_id: "bob".to_owned(),
        is_org_admin: false,
        requested_cursor: None,
        ..snap_in.clone()
    };
    assert_eq!(
        apply_org_read_model_response(&mut db, &bob_same).unwrap(),
        ApplyOrgReadModelOutcome::AlreadyApplied
    );
    assert_eq!(
        load_applied_org_read_model_cursor(&mut db, org_id, "bob").unwrap(),
        Some("cur-1".to_owned())
    );
    // An unknown/inactive user replaying the same cursor is treated as Stale and not added.
    let eve_same = ApplyOrgReadModelInput {
        requester_user_id: "eve".to_owned(),
        is_org_admin: false,
        requested_cursor: None,
        ..snap_in.clone()
    };
    assert_eq!(
        apply_org_read_model_response(&mut db, &eve_same).unwrap(),
        ApplyOrgReadModelOutcome::Stale
    );
    assert_eq!(
        load_applied_org_read_model_cursor(&mut db, org_id, "eve").unwrap(),
        None
    );

    // Mismatched member_count fails binding check and rolls back cleanly!
    let mut bad_delta = ApplyOrgReadModelInput {
        requested_cursor: Some("cur-1".to_owned()),
        mode: OrgReadModelMode::Delta,
        state: OrgReadModelStateRow {
            cursor: "cur-2".to_owned(),
            ..state_v1
        },
        directory_users: None,
        groups: None,
        replaced_memberships: vec![ReplacedGroupMembership {
            group_id: "grp-eng".to_owned(),
            state_hash: "sh-eng-1".to_owned(),
            members: Vec::new(),
        }],
        deleted_group_ids: Vec::new(),
        grants: None,
        ..snap_in
    };
    assert!(matches!(
        apply_org_read_model_response(&mut db, &bad_delta),
        Err(RepoError::CorruptRow { .. })
    ));
    assert_eq!(
        load_org_read_model_state(&mut db, org_id)
            .unwrap()
            .unwrap()
            .cursor,
        "cur-1"
    );

    // Delta removing bob prunes bob from requesters; purging alice then cascades shared state.
    bad_delta.replaced_memberships = Vec::new();
    bad_delta.directory_users = Some(vec![dir_user(
        org_id,
        "alice",
        OrgDirectoryUserStatus::Active,
    )]);
    assert_eq!(
        apply_org_read_model_response(&mut db, &bad_delta).unwrap(),
        ApplyOrgReadModelOutcome::Applied
    );
    assert_eq!(
        load_applied_org_read_model_cursor(&mut db, org_id, "bob").unwrap(),
        None
    );
    // Delta dropping grp-eng from groups without deleted_group_ids cleans up its members
    // and its name, and no other organization's.
    name_engineers(&mut db, [org_id, "org-other"]);
    let mut drop_group_delta = bad_delta.clone();
    drop_group_delta.state.cursor = "cur-3".to_owned();
    drop_group_delta.requested_cursor = Some("cur-2".to_owned());
    drop_group_delta.directory_users = None;
    drop_group_delta.groups = Some(vec![snap_in.groups.as_ref().unwrap()[0].clone()]);
    assert_eq!(
        apply_org_read_model_response(&mut db, &drop_group_delta).unwrap(),
        ApplyOrgReadModelOutcome::Applied
    );
    assert_eq!(
        load_org_group_members(&mut db, org_id, Some("grp-eng")).unwrap(),
        Vec::new()
    );
    assert_eq!(list_group_names(&mut db, org_id).unwrap(), []);
    assert_eq!(list_group_names(&mut db, "org-other").unwrap().len(), 1);

    save_group_name(&mut db, org_id, &name_of("grp-eng", "sh-eng-1"), None).unwrap();
    purge_org_access_projection(&mut db, org_id, "alice").unwrap();
    assert_eq!(list_group_names(&mut db, org_id).unwrap(), []);
    assert_eq!(load_org_read_model_state(&mut db, org_id).unwrap(), None);
    assert_eq!(load_org_groups(&mut db, org_id).unwrap(), Vec::new());
}

#[test]
fn out_of_catalog_member_group_rejects_stale_state_hash() {
    let mut db = open_db();
    let org_id = "org-ooc";
    let mut snap = sample_read_model_snapshot(org_id);
    // Omit `grp-members` from `groups` catalog while supplying stale member-group rows.
    snap.groups = Some(vec![snap.groups.as_ref().unwrap()[1].clone()]);
    snap.replaced_memberships[0].state_hash = "sh-mem-STALE".to_owned();
    assert!(matches!(
        apply_org_read_model_response(&mut db, &snap),
        Err(RepoError::CorruptRow { .. })
    ));
}
