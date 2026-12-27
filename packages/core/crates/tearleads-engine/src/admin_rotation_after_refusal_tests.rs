//! A rotation finds a change saved whose answer never came. The server refuses it when it
//! comes again, which does not say whether it was made. The rotation goes on either way.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::device_enrollments::get_pending_personal_org_rotation;
use tearleads_client::repos::local_sync_notices::list_local_sync_notices;
use tearleads_client::repos::principal_policy::{
    PrincipalMutationJournalRow, claim_principal_mutation_journal, get_principal_mutation_journal,
};

use crate::admin::personal_org_rotation::PendingPersonalOrgRotationFlushOutcome;
use crate::admin_personal_org_rotation_tests::{
    build_user_keys_map, run_flush, setup_with_admin_grants,
};
use crate::admin_shared_org_rotation_fixtures::{
    ADMIN_GRP, CommitFate, Failure, MEMBER_GRP, ORG_ID, ORIGIN, SharedOrg,
};
use crate::sync::SyncError;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::test_support::TestRng;

/// The changes that are saved in `db`, and what the user was told.
fn saved_and_told<S: StoragePort>(db: &mut S) -> (i64, Vec<String>) {
    let saved = db
        .exec(&SqlQuery {
            sql: r#"SELECT count(*) AS saved FROM "principal_mutation_journal""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let Some(SqlValue::Integer(saved)) = saved.rows[0].columns.get("saved") else {
        panic!("no count");
    };
    let notices = list_local_sync_notices(db).unwrap();
    let told = notices.into_iter().map(|notice| notice.message).collect();
    (*saved, told)
}

/// The change that is saved in `db`.
fn saved_row<S: StoragePort>(db: &mut S) -> PrincipalMutationJournalRow {
    let sql = r#"SELECT "scope_id" FROM "principal_mutation_journal""#.to_owned();
    let bindings = Vec::new();
    let found = db.exec(&SqlQuery { sql, bindings }).unwrap();
    let Some(SqlValue::Text(id)) = found.rows[0].columns.get("scope_id") else {
        panic!("no saved change");
    };
    get_principal_mutation_journal(db, id).unwrap().unwrap()
}

/// An organization whose two groups both need a new key, because Alice removed a device.
/// Bob's install sent the first one, and got no answer.
fn unanswered(rng: &mut TestRng, was_made: bool) -> SharedOrg {
    let mut org = SharedOrg::create(rng, &[]);
    org.renew_founders_key(rng);
    if was_made {
        org.http.fates = vec![CommitFate::AnswerIsLost];
    } else {
        org.http
            .fail(&commit_of(ADMIN_GRP), Failure::Status(503), 1);
    }
    let _ = org.rotate(rng).unwrap_err();
    assert_eq!(org.http.rotated.len(), usize::from(was_made));
    assert_eq!(saved_and_told(&mut org.bob_device.db), (1, Vec::new()));
    org
}

fn commit_of(group_id: &str) -> String {
    format!("/organizations/{ORG_ID}/groups/{group_id}/policy-commit")
}

#[test]
fn a_shared_rotation_goes_on_after_a_refusal() {
    for (was_made, status) in [(true, 403), (true, 409), (false, 403), (false, 404)] {
        let mut rng = TestRng(201);
        let mut org = unanswered(&mut rng, was_made);

        org.http
            .fail(&commit_of(ADMIN_GRP), Failure::Status(status), 1);
        let _ = org.rotate_all(&mut rng);
        assert_eq!(
            org.http.rotated,
            [ADMIN_GRP, MEMBER_GRP],
            "{was_made} {status}"
        );
        // Nobody asked for it, so nobody has to hear of it.
        assert_eq!(saved_and_told(&mut org.bob_device.db), (0, Vec::new()));
    }
}

/// Without an answer, or without the history, nobody knows what became of the change.
#[test]
fn a_shared_rotation_waits_while_nobody_knows() {
    let history = format!("/principals/organization/{ORG_ID}/policy");
    for (refusal, unread) in [(503, None), (429, None), (403, Some(&history))] {
        let mut rng = TestRng(202);
        let mut org = unanswered(&mut rng, true);

        org.http
            .fail(&commit_of(ADMIN_GRP), Failure::Status(refusal), 1);
        if let Some(path) = unread {
            org.http.fail(path, Failure::Status(500), 1);
        }
        let _ = org.rotate(&mut rng).unwrap_err();
        assert_eq!(saved_and_told(&mut org.bob_device.db), (1, Vec::new()));

        // It does not wait for longer than that.
        let _ = org.rotate_all(&mut rng);
        assert_eq!(org.http.rotated, [ADMIN_GRP, MEMBER_GRP]);
        assert_eq!(saved_and_told(&mut org.bob_device.db), (0, Vec::new()));
    }
}

/// Both groups have their new keys, and only the answer to the last one is missing.
#[test]
fn a_shared_rotation_says_that_it_settled_a_change_and_rotated_nothing() {
    let mut rng = TestRng(204);
    let mut org = SharedOrg::create(&mut rng, &[]);
    org.renew_founders_key(&mut rng);
    let first = org.rotate(&mut rng).unwrap();
    assert!(!first.effects.settled_change);
    org.http.fates = vec![CommitFate::AnswerIsLost];
    let _ = org.rotate(&mut rng).unwrap_err();
    assert_eq!(org.http.rotated, [ADMIN_GRP, MEMBER_GRP]);
    assert_eq!(saved_and_told(&mut org.bob_device.db), (1, Vec::new()));

    org.http
        .fail(&commit_of(MEMBER_GRP), Failure::Status(403), 1);
    let settled = org.rotate(&mut rng).unwrap();
    assert_eq!(settled.rotated_group_ids, Vec::<String>::new());
    assert!(settled.effects.settled_change);
    assert_eq!(saved_and_told(&mut org.bob_device.db), (0, Vec::new()));
}

#[test]
fn a_rotation_after_a_device_removal_goes_on_after_a_refusal() {
    let mut rng = TestRng(203);
    let (root, _dir1, mut db, _dir3, _db3, mut http) = setup_with_admin_grants(&mut rng, &[]);
    let mat = build_user_keys_map(&mut db);
    let actor = mat.actor(&root);
    let mut held = HeldProjectionCitations::default();
    http.refusals = vec![503];
    let err = run_flush(&mut db, &mut http, &mut rng, &mut held, &actor).unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 503));
    assert_eq!(saved_and_told(&mut db), (1, Vec::new()));
    let unanswered = saved_row(&mut db);

    http.refusals = vec![409];
    let _ = run_flush(&mut db, &mut http, &mut rng, &mut held, &actor).unwrap();
    assert_eq!(http.commit_count, 2);
    assert_eq!(saved_and_told(&mut db), (0, Vec::new()));
    let marker = get_pending_personal_org_rotation(&mut db, ORIGIN, actor.user_id);
    assert_eq!(marker.unwrap(), None);

    // With nothing left to rotate, a change that was settled still has to be announced.
    let nothing = run_flush(&mut db, &mut http, &mut rng, &mut held, &actor).unwrap();
    assert!(matches!(
        nothing,
        PendingPersonalOrgRotationFlushOutcome::None
    ));
    claim_principal_mutation_journal(&mut db, &unanswered).unwrap();
    http.refusals = vec![409];
    let settled = run_flush(&mut db, &mut http, &mut rng, &mut held, &actor).unwrap();
    let PendingPersonalOrgRotationFlushOutcome::Rotated {
        rotated_admins,
        rotated_members,
        effects,
    } = settled
    else {
        panic!("nobody hears of the settled change");
    };
    assert!(!rotated_admins && !rotated_members && effects.settled_change);
    assert_eq!(http.commit_count, 2);
    assert_eq!(saved_and_told(&mut db), (0, Vec::new()));
}
