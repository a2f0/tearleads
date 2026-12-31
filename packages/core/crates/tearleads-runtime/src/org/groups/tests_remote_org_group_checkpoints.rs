//! Which state of a container a group change may give a key of. An older one is
//! signed as well, and still admits people who have left.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::list_security_incidents;

use super::*;
use crate::sync::tests_sync_credentials_device::run_sql;
use crate::sync::tests_wave8b_runtime::init_authed_sync;

impl Groups {
    /// The refusal to a change whose containers the server answered with the
    /// state from before this device last wrote to them, and the incidents that
    /// were recorded for it.
    fn refusal_of_the_first_state(&mut self, operation: &str, change: &Value) -> (String, usize) {
        let asked = self.ask(operation, change);
        let first = projection_batch(ORG_ID, &[&self.container]);
        self.refusal_after_reading(&asked, &first)
    }

    /// The refusal to a change once the server has sent `answer` for the container
    /// that the engine asked for, and the incidents that were recorded for it.
    pub(super) fn refusal_after_reading(
        &mut self,
        asked: &Value,
        answer: &Value,
    ) -> (String, usize) {
        let (id, _, url, _) = first_http(asked);
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        let done = deliver_json(&self.host, &mut self.state, id, 200, answer);
        assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["ok"], false, "{result}");
        let mut storage = HostStoragePort::new(&self.host);
        let incidents = list_security_incidents(&mut storage, 10).unwrap();
        (
            result["error"].as_str().unwrap().to_owned(),
            incidents.len(),
        )
    }
}

#[test]
fn no_key_is_wrapped_for_a_container_older_than_the_one_verified() {
    let removal = json!({ "userId": BOB_ID });
    for (operation, change) in [
        ("setGrant", write_grant()),
        ("removeUserFromGroup", removal),
    ] {
        let mut groups = Groups::new();
        let _ = groups.create();
        let _ = groups.commit("addUserToGroup", &add_bob());
        let (id, _, _, body) = first_http(&groups.ask_for_grant());
        let before = &groups.container.bundle["state"];
        let ack = build_share_ack(&body["groupPolicy"]["containerMutations"][0], before);
        let granted = answer_grant(&mut groups, id, &body, &json!([ack]));
        assert_eq!(granted["data"]["outcome"], "committed", "{granted}");

        let (error, incidents) = groups.refusal_of_the_first_state(operation, &change);
        assert!(
            error.contains("older than the local checkpoint"),
            "{operation}: {error}"
        );
        assert_eq!(incidents, 1, "{operation}");
    }
}

/// Get Info shows who can open a folder from the copy that this device has checked, as long
/// as it has checked no later one.
#[test]
fn a_kept_container_behind_the_one_verified_is_asked_for_again() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    let grant = json!({ "accessLevel": "read", "subjectId": BOB_ID, "subjectType": "user" });
    let leaf = json!({
        "organizationId": ORG_ID, "containerId": "ctr-kept", "epoch": 1, "directGrants": [grant],
    });
    let kept = json!({
        "containerId": "ctr-kept", "path": [{ "state": leaf }], "containerKeks": [{}],
    });
    let sync = state.sync.as_mut().unwrap();
    sync.executor
        .as_mut()
        .unwrap()
        .prime_verified_container_projection("ctr-kept".to_owned(), kept);
    let found = crate::test_host::read_folder_access_proto(&host, &mut state, "ctr-kept");
    assert!(found.effects.is_empty(), "{found:?}");
    let data = crate::test_host::parse_workflow_data_json(
        crate::test_host::last_remote_workflow_result(&found),
    );
    assert_eq!(data["grants"][0]["subjectId"], BOB_ID, "{found:?}");

    let _ = advance_access_manifest_checkpoint(
        &mut HostStoragePort::new(&host),
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: "ctr-kept".to_owned(),
            epoch: 2,
            manifest_hash: "e".repeat(64),
            updated_at: "2026-04-07T00:00:04.000Z".to_owned(),
        },
    )
    .unwrap();
    let asked = crate::test_host::read_folder_access_proto(&host, &mut state, "ctr-kept");
    let (_, _, url, _) = crate::test_host::find_proto_http(&asked).unwrap();
    assert!(url.ends_with("/writer-projections/query"), "{url}");
}

/// The keys held for Bob are not the ones that his entry in Members commits to.
#[test]
fn no_group_key_goes_to_an_identity_that_the_policy_does_not_name() {
    let mut groups = Groups::new();
    let _ = groups.create();
    let mut enrolment = add_bob();
    enrolment["groupId"] = json!(MEMBER_GRP);
    let _ = groups.commit("addUserToGroup", &enrolment);
    let another = encode_canonical_base64(&groups.fx.alice.encap_key);
    let sql = format!(
        "UPDATE trusted_user_identity_pins SET encapsulation_public_key = '{another}' \
         WHERE user_id = '{BOB_ID}'"
    );
    run_sql(&groups.host, &sql);
    let done = groups.ask("addUserToGroup", &add_bob());
    assert_eq!(done["effects"], json!([]), "{done}");
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{result}");
    assert!(
        result["error"].as_str().unwrap().contains(BOB_ID),
        "{result}"
    );
    let mut storage = HostStoragePort::new(&groups.host);
    let incidents = list_security_incidents(&mut storage, 10).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].code, "hash_mismatch");
}
