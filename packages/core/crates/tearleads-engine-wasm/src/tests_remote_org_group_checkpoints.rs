//! Which state of a container a group change may give a key of. An older one is
//! signed as well, and still admits people who have left.

use tearleads_client::repos::incidents::list_security_incidents;

use super::*;

impl Groups {
    /// The refusal to a change whose containers the server answered with the
    /// state from before this device last wrote to them, and the incidents that
    /// were recorded for it.
    fn refusal_of_the_first_state(&mut self, operation: &str, change: &Value) -> (String, usize) {
        let (id, _, url, _) = first_http(&self.ask(operation, change));
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        let first = projection_batch(ORG_ID, &[&self.container]);
        let done = deliver_json(&self.host, &mut self.state, id, 200, &first);
        assert_eq!(done["effects"], json!([]), "{done}");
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
        cache_policy(&groups.host, &body["organizationPolicy"]);
        groups.directory_hash = compute_authored_policy_head(&body["organizationPolicy"])
            .unwrap()
            .state_hash;

        let (error, incidents) = groups.refusal_of_the_first_state(operation, &change);
        assert!(
            error.contains("older than the local checkpoint"),
            "{operation}: {error}"
        );
        assert_eq!(incidents, 1, "{operation}");
    }
}
