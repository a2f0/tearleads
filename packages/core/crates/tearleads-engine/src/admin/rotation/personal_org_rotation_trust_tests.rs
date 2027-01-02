//! Whom a rotation trusts, and which version of a group it reads.
#![allow(clippy::unwrap_used)]

use std::sync::{Arc, Mutex};

use serde_json::json;
use tearleads_client::schema::ensure_all_client_tables;
use tearleads_sqlite::NativeSqliteConnection;

use super::super::personal_org_rotation_acks::PolicyReadScope;
use super::super::policy_types::PrincipalHeadRef;
use super::*;
use crate::sync::ids::OrganizationId;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, authed_mock_client, status_resp,
};
use crate::sync::tests::sync_device_chain_tests::build_device_chain_fixture;
use crate::test_support::FixedClock;

/// A rotation asks for the version of a group that the organization lists. For a group that
/// it does not list, there is no version to ask for.
#[test]
fn a_group_is_read_as_the_organization_lists_it() {
    let listed = "ab".repeat(32);
    let descriptor = OrganizationAuthorityDescriptor {
        organization_id: "org-1".to_owned(),
        admin_group_id: "admins".to_owned(),
        member_group_id: "members".to_owned(),
        group_heads: vec![PrincipalHeadRef {
            principal_type: "group".to_owned(),
            principal_id: "members".to_owned(),
            version: 3,
            key_epoch: 2,
            key_fingerprint: "cd".repeat(32),
            state_hash: listed.clone(),
        }],
    };
    let scope = PolicyReadScope {
        organization_id: OrganizationId::new("org-1"),
        now_iso: "2026-06-02T00:00:00.000Z",
        now_epoch_ms: 1_780_358_400_000,
    };
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&asked);
    let mut http = DynamicMockHttp::new(move |request| {
        log.lock().unwrap().push(request.url.clone());
        status_resp(500, &json!({ "error": "broken" }))
    });
    let clock = FixedClock(1_780_358_400_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1).unwrap();
    let trust = ResolvedRotationTrust::new();
    for group_id in ["members", "admins"] {
        let read = scope.group(&descriptor, group_id, None);
        assert!(load_group_summary(&mut db, &mut client, &trust, &read).is_err());
    }
    let asked = asked.lock().unwrap();
    let [members, admins] = asked.as_slice() else {
        panic!("expected one request for each group: {asked:?}");
    };
    assert!(
        members.contains("/principals/group/members/policy?"),
        "{members}"
    );
    assert!(
        members.contains(&format!("stateHash={listed}")),
        "{members}"
    );
    assert!(
        admins.contains("/principals/group/admins/policy"),
        "{admins}"
    );
    assert!(!admins.contains("stateHash="), "{admins}");
}

#[test]
fn remove_target_purges_policy_writer_and_chain_history_trust() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1).unwrap();
    let dana = build_device_chain_fixture();
    let synced = dana.pin_and_sync(&mut db, &[&dana.link1], &dana.hash1);

    let mut trust = ResolvedRotationTrust::new();
    trust
        .register_verified_user_chain(dana.user_id, &dana.root_sign_pk, &synced)
        .unwrap();
    trust.add_policy_signer("other-user", "fp-other", vec![1, 2, 3]);

    assert!(trust.member_targets.contains_key(dana.user_id));
    assert!(trust.user_targets.contains_key(dana.user_id));
    assert!(
        trust
            .policy_signers
            .iter()
            .any(|s| s.user_id == dana.user_id)
    );
    assert!(
        trust
            .writer_signers
            .iter()
            .any(|(id, _)| id.writer_user_id == dana.user_id)
    );
    assert!(trust.user_chain_histories.contains_key(dana.user_id));

    trust.remove_target(dana.user_id);

    assert!(!trust.member_targets.contains_key(dana.user_id));
    assert!(!trust.user_targets.contains_key(dana.user_id));
    assert!(
        !trust
            .policy_signers
            .iter()
            .any(|s| s.user_id == dana.user_id),
        "refused user remained in policy_signers"
    );
    assert!(
        !trust
            .writer_signers
            .iter()
            .any(|(id, _)| id.writer_user_id == dana.user_id),
        "refused user remained in writer_signers"
    );
    assert!(
        !trust.user_chain_histories.contains_key(dana.user_id),
        "refused user remained in user_chain_histories"
    );
    assert!(
        trust
            .policy_signers
            .iter()
            .any(|s| s.user_id == "other-user")
    );
}
