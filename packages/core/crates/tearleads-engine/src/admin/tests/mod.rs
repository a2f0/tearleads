//! Unit and integration tests for `crate::admin`.

use tearleads_client::ports::{HttpPort, SqlQuery, SqlValue, StoragePort};

use crate::admin::http::AdminHttpClient;
use crate::sync::http::SessionContext;
use crate::test_support::FixedClock;

pub(crate) const TEST_API_ORIGIN: &str = "https://api.tearleads.test";

pub(crate) fn test_admin_client<'a, H: HttpPort>(
    http: &'a mut H,
    clock: &'a FixedClock,
    user_id: &str,
    token: &str,
) -> AdminHttpClient<'a, H, FixedClock> {
    let mut client = match AdminHttpClient::new(TEST_API_ORIGIN, http, clock) {
        Ok(client) => client,
        Err(err) => panic!("AdminHttpClient::new failed: {err:?}"),
    };
    if let Err(err) = client.set_session(SessionContext {
        user_id: user_id.to_owned(),
        token: token.to_owned(),
        issued_at_ms: clock.0,
        login_ws_ticket: None,
    }) {
        panic!("AdminHttpClient::set_session failed: {err:?}");
    }
    client
}

pub(crate) fn count_table_rows<S: StoragePort + ?Sized>(db: &mut S, table: &str) -> i64 {
    let res = match db.exec(&SqlQuery {
        sql: format!(r#"SELECT COUNT(*) AS n FROM "{table}""#),
        bindings: Vec::new(),
    }) {
        Ok(res) => res,
        Err(err) => panic!("count_table_rows({table}) failed: {err:?}"),
    };
    match res.rows.first().and_then(|row| row.columns.get("n")) {
        Some(SqlValue::Integer(n)) => *n,
        other => panic!("expected integer count for {table}, got {other:?}"),
    }
}

pub(crate) mod admin_cross_org_identity_isolation_tests;
pub(crate) mod admin_damaged_policy_tests;
pub(crate) mod admin_granted_folders_tests;
pub(crate) mod admin_grants_billing_tests;
pub(crate) mod admin_group_commit_deleted_tests;
pub(crate) mod admin_group_commit_fixtures;
pub(crate) mod admin_group_commit_founder_tests;
pub(crate) mod admin_group_commit_member_key_tests;
pub(crate) mod admin_group_commit_tests;
pub(crate) mod admin_group_commit_vector_tests;
pub(crate) mod admin_group_metadata_tests;
pub(crate) mod admin_invented_identity_fixtures;
pub(crate) mod admin_key_look_facts_tests;
pub(crate) mod admin_key_look_schedule_tests;
pub(crate) mod admin_leave_request_check_fixtures;
pub(crate) mod admin_leave_request_check_tests;
pub(crate) mod admin_member_identity_tests;
pub(crate) mod admin_org_create_tests;
pub(crate) mod admin_org_read_model_edge_tests;
pub(crate) mod admin_org_read_model_tests;
pub(crate) mod admin_personal_org_rotation_fixtures;
pub(crate) mod admin_personal_org_rotation_stale_tests;
pub(crate) mod admin_personal_org_rotation_tests;
pub(crate) mod admin_policy_history_page_admins_tests;
pub(crate) mod admin_policy_history_page_denied_tests;
pub(crate) mod admin_policy_history_page_fixtures;
pub(crate) mod admin_policy_history_page_local_tests;
pub(crate) mod admin_policy_history_page_tests;
pub(crate) mod admin_policy_history_page_warm_tests;
pub(crate) mod admin_policy_history_prune_tests;
pub(crate) mod admin_policy_history_resume_security_tests;
pub(crate) mod admin_policy_history_resume_tests;
pub(crate) mod admin_policy_history_security_tests;
pub(crate) mod admin_policy_history_tests;
pub(crate) mod admin_policy_journal_tests;
pub(crate) mod admin_policy_tests;
pub(crate) mod admin_root_ops_tests;
pub(crate) mod admin_root_requests_tests;
pub(crate) mod admin_root_tests;
pub(crate) mod admin_roster_vouching_checkpoint_tests;
pub(crate) mod admin_roster_vouching_fixtures;
pub(crate) mod admin_roster_vouching_tests;
pub(crate) mod admin_roster_vouching_unknown_signer_tests;
pub(crate) mod admin_rotation_after_refusal_tests;
pub(crate) mod admin_shared_org_rotation_carol_fixtures;
pub(crate) mod admin_shared_org_rotation_direct_fixtures;
pub(crate) mod admin_shared_org_rotation_direct_tests;
pub(crate) mod admin_shared_org_rotation_fixtures;
pub(crate) mod admin_shared_org_rotation_folder_fixtures;
pub(crate) mod admin_shared_org_rotation_folder_tests;
pub(crate) mod admin_shared_org_rotation_history_fixtures;
pub(crate) mod admin_shared_org_rotation_recipient_tests;
pub(crate) mod admin_shared_org_rotation_refusal_tests;
pub(crate) mod admin_shared_org_rotation_retry_tests;
pub(crate) mod admin_shared_org_rotation_tests;
pub(crate) mod admin_unknown_signer_tests;
