//! Get Info shows who can open a folder, and only as this device has checked it.

use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_engine::sync::http::DEFAULT_MAX_PREPARATION_ATTEMPTS;

use super::*;
use crate::auth::tests_remote_auth_ops::call_raw;

pub(super) fn bearer(step: &Value) -> &Value {
    let headers = step["effects"][0]["headers"].as_array().unwrap();
    let header = headers.iter().find(|h| h["name"] == "Authorization");
    &header.unwrap()["value"]
}

pub(super) fn assert_read_requires_live_sync(read_payload: &Value) {
    let mut groups = Groups::signed_out();
    let method = "remoteContainerMutation";
    let refused = call_raw(&groups.host, &mut groups.state, method, read_payload);
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(refused.to_string().contains("installed sync credentials"));
    groups.install_credentials();
    let asked = call_ok(&groups.host, &mut groups.state, method, read_payload);
    let _ = first_http(&asked);
}

pub(super) fn assert_preparation_retries_and_renews_token(
    shared: &mut Shared,
    mut ask: impl FnMut(&mut Shared) -> Value,
) -> Value {
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    let wait = |shared: &mut Shared, step: &Value| {
        let (id, ..) = first_http(step);
        let Groups { host, state, .. } = &mut shared.groups;
        deliver_json(host, state, id, 202, &pending)
    };
    let mut next = ask(shared);
    let (workflow, _, url, body) = first_http(&next);
    for _ in 1..DEFAULT_MAX_PREPARATION_ATTEMPTS {
        next = wait(shared, &next);
        let (_, _, again, same) = first_http(&next);
        assert_eq!((again, same), (url.clone(), body.clone()));
    }
    let gone = wait(shared, &next);
    assert_eq!(gone["effects"], json!([]), "{gone}");
    let read = &gone["lastWorkflowResult"];
    assert_eq!(read["ok"], false, "{read}");
    assert_eq!(read["requestId"], json!(workflow));

    let next = ask(shared);
    let engine = &mut shared.groups.state.sync.as_mut().unwrap().engine;
    let mut renewed = engine.session().unwrap().clone();
    renewed.token = "tok-renewed".to_owned();
    engine.replace_session_snapshot(Some(renewed));
    assert_ne!(bearer(&next), "Bearer tok-renewed");
    let retried = wait(shared, &next);
    assert_eq!(bearer(&retried), "Bearer tok-renewed");
    retried
}

/// What the server answers for `folder` if it leaves out what the folder gives Bob. Nobody
/// signed that.
fn without_bob(folder: &Value) -> Value {
    let mut answer = served(folder);
    let last = folder["path"].as_array().unwrap().last().unwrap();
    let hash = last["manifestHash"].as_str().unwrap();
    let grants = &mut answer["bundles"][hash]["state"]["directGrants"];
    let grants = grants.as_array_mut().unwrap();
    let before = grants.len();
    grants.retain(|grant| grant["subjectId"] != BOB_ID);
    assert_eq!(grants.len() + 1, before);
    answer
}

impl Shared {
    fn ask_folder(&mut self) -> Value {
        let read = json!({ "operation": "readFolderAccess", "containerId": CONTAINER_ID });
        let Groups { host, state, .. } = &mut self.groups;
        call_ok(host, state, "remoteContainerMutation", &read)
    }

    /// Asks who can open the folder, about which the server answers `folder`, and answers
    /// what else the engine reads for that. Returns the result.
    fn read_folder(&mut self, folder: &Value) -> Value {
        let mut next = self.ask_folder();
        for _ in 0..12 {
            next = self.groups.serve_policies(&self.server, next).0;
            if next["activeHttpRequestIds"] == json!([]) {
                return next["lastWorkflowResult"].clone();
            }
            next = self.serve(folder, &next);
        }
        panic!("the read does not end: {next}");
    }

    pub(super) fn incidents(&self) -> Vec<(String, Option<String>)> {
        let mut storage = HostStoragePort::new(&self.groups.host);
        let found = list_security_incidents(&mut storage, 10).unwrap();
        found
            .into_iter()
            .map(|incident| (incident.operation, incident.object_id))
            .collect()
    }
}

#[test]
fn everybody_whom_the_signed_folder_names_is_shown() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let read = shared.read_folder(&served(&folder));
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read["operation"], "readFolderAccess");
    let data = &read["data"];
    assert_eq!(data["status"], "read");

    let row = |kind: &str, id: &str, level: &str| {
        json!({
            "accessLevel": level, "inherited": false, "sourceContainerId": CONTAINER_ID,
            "subjectId": id, "subjectType": kind,
        })
    };
    let mut users = [row("user", USER_ID, "admin"), row("user", BOB_ID, "read")];
    users.sort_by_key(|row| row["subjectId"].as_str().unwrap().to_owned());
    let [first, second] = users;
    let group = data["grants"][0].clone();
    assert_eq!(group["subjectId"], GROUP_ID);
    assert_eq!(data["grants"], json!([group, first, second]));

    let bundle = folder["path"].as_array().unwrap().last().unwrap();
    let key = folder["containerKeks"].as_array().unwrap().last().unwrap();
    let state = &bundle["state"];
    assert_eq!(
        data["levels"],
        json!([{
            "containerId": CONTAINER_ID,
            "containerKeyEpoch": key["containerKeyEpoch"],
            "containerKeyEpochId": key["containerKeyEpochId"],
            "directGrantCount": 3,
            "eventHash": state["eventHash"],
            "keyEpochHash": key["keyEpochHash"],
            "keyTargetHash": key["keyTargetHash"],
            "manifestHash": bundle["manifestHash"],
            "manifestHistoryCount": key["containerManifestHistory"].as_array().unwrap().len(),
            "parentContainerId": null,
            "parentContainerKeyEpochId": null,
            "parentManifestHash": null,
            "recipientTargetCount": 3,
            "referencedPrincipalCount": 1,
            "wrapCount": 3,
        }])
    );
    assert_eq!(shared.incidents(), []);
}

/// The page used to show the answer as it came, here without Bob.
#[test]
fn a_server_hides_nobody_who_can_open_the_folder() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let read = shared.read_folder(&without_bob(&folder));
    assert_eq!(read["ok"], false, "{read}");
    assert!(read.get("data").is_none(), "{read}");
    let refused = (
        "container.destination.verify".to_owned(),
        Some(CONTAINER_ID.to_owned()),
    );
    assert_eq!(shared.incidents(), [refused], "{read}");
}

#[test]
fn a_folder_that_the_server_does_not_hand_out_is_told_from_a_failure() {
    let mut shared = Shared::new();
    for status in [403, 404] {
        let asked = shared.ask_folder();
        let answer = json!({
            "bundles": {},
            "omittedBundles": [],
            "policyEvidenceByOrganization": {},
            "results": [{
                "containerId": CONTAINER_ID,
                "failure": { "status": status, "code": "container_unavailable", "error": "no" },
            }],
        });
        let read = shared.serve(&answer, &asked);
        let read = &read["lastWorkflowResult"];
        assert_eq!(read["ok"], true, "{read}");
        assert_eq!(read["data"], json!({ "status": "unavailable" }));

        // A refusal of the request itself says nothing of the folder.
        let (id, ..) = first_http(&shared.ask_folder());
        let Groups { host, state, .. } = &mut shared.groups;
        let refusal = json!({ "error": "no", "code": "forbidden" });
        let read = deliver_json(host, state, id, status, &refusal);
        let read = &read["lastWorkflowResult"];
        assert_eq!(read["ok"], false, "{read}");
        assert_eq!(read["status"], status);
    }
    assert_eq!(shared.incidents(), []);
}

/// The server collects the history of a folder first, and says so until it has it.
#[test]
fn a_folder_that_the_server_still_prepares_is_asked_for_again() {
    let mut shared = Shared::new();
    let mut next = assert_preparation_retries_and_renews_token(&mut shared, Shared::ask_folder);
    let folder = served(&shared.projection);
    next = shared.serve(&folder, &next);
    let read = shared.groups.serve_policies(&shared.server, next).0;
    assert_eq!(read["lastWorkflowResult"]["ok"], true, "{read}");
}

#[test]
fn a_folder_read_never_answers_another_users_session() {
    let mut shared = Shared::new();
    let asked = shared.ask_folder();
    let engine = &mut shared.groups.state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = BOB_ID.to_owned();
    engine.replace_session_snapshot(Some(other));
    let folder = served(&shared.projection);
    let read = shared.serve(&folder, &asked);
    let read = &read["lastWorkflowResult"];
    assert_eq!(read["ok"], false, "{read}");
    assert!(read["error"].as_str().unwrap().contains("user changed"));
}

#[test]
fn a_folder_read_stops_if_its_organization_is_paused_meanwhile() {
    let mut shared = Shared::new();
    let asked = shared.ask_folder();
    let _ = call_ok(
        &shared.groups.host,
        &mut shared.groups.state,
        "setOrgSyncPause",
        &json!({ "organizationId": ORG_ID, "paused": true }),
    );
    let folder = served(&shared.projection);
    let read = shared.serve(&folder, &asked);
    let read = &read["lastWorkflowResult"];
    assert_eq!(read["ok"], false, "{read}");
    assert_eq!(read["errorCode"], "org_sync_paused", "{read}");
}

/// Nothing can be checked before live sync has started. The SDK knows this refusal by its
/// text, and waits.
#[test]
fn a_folder_read_needs_live_sync() {
    assert_read_requires_live_sync(&json!({
        "operation": "readFolderAccess",
        "containerId": CONTAINER_ID,
    }));
}
