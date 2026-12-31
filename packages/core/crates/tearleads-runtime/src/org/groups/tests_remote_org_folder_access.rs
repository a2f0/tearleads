//! Get Info shows who can open a folder, and only as this device has checked it.

use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_engine::sync::http::DEFAULT_MAX_PREPARATION_ATTEMPTS;
use tearleads_proto::engine::v1 as pb;

use super::*;
use crate::test_host::{
    deliver_http_json_proto, find_proto_http, find_send_http_effect, last_remote_workflow_result,
    parse_workflow_data_json, read_folder_access_proto, remote_container_mutation_proto,
    remote_container_mutation_res_proto,
};

pub(super) fn bearer(step: &pb::SyncStatus) -> &str {
    let http = find_send_http_effect(step).unwrap();
    http.headers
        .iter()
        .find(|h| h.name == "Authorization")
        .unwrap()
        .value
        .as_str()
}

pub(super) fn assert_read_requires_live_sync(req: &pb::RemoteContainerMutationRequest) {
    let mut groups = Groups::signed_out();
    let refused = remote_container_mutation_res_proto(&groups.host, &mut groups.state, req)
        .expect_err("expected refusal without credentials");
    assert!(
        refused.message.contains("installed sync credentials"),
        "{refused:?}"
    );
    groups.install_credentials();
    let asked = remote_container_mutation_proto(&groups.host, &mut groups.state, req);
    assert!(find_proto_http(&asked).is_some(), "{asked:?}");
}

pub(super) fn assert_preparation_retries_and_renews_token(
    shared: &mut Shared,
    mut ask: impl FnMut(&mut Shared) -> pb::SyncStatus,
) -> pb::SyncStatus {
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    let wait = |shared: &mut Shared, step: &pb::SyncStatus| {
        let (id, ..) = find_proto_http(step).unwrap();
        let Groups { host, state, .. } = &mut shared.groups;
        deliver_http_json_proto(host, state, id, 202, &pending)
    };
    let mut next = ask(shared);
    let (workflow, _, url, body) = find_proto_http(&next).unwrap();
    for _ in 1..DEFAULT_MAX_PREPARATION_ATTEMPTS {
        next = wait(shared, &next);
        let (_, _, again, same) = find_proto_http(&next).unwrap();
        assert_eq!((again, same), (url.clone(), body.clone()));
    }
    let gone = wait(shared, &next);
    assert!(gone.effects.is_empty(), "{gone:?}");
    let read = last_remote_workflow_result(&gone);
    assert!(!read.ok, "{read:?}");
    assert_eq!(read.request_id, Some(workflow));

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
    fn ask_folder(&mut self) -> pb::SyncStatus {
        let Groups { host, state, .. } = &mut self.groups;
        read_folder_access_proto(host, state, CONTAINER_ID)
    }

    fn serve_proto(&mut self, container: &Value, step: &pb::SyncStatus) -> pb::SyncStatus {
        let (id, _, url, _) = find_proto_http(step).unwrap();
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        let Groups { host, state, .. } = &mut self.groups;
        deliver_http_json_proto(host, state, id, 200, container)
    }

    /// Asks who can open the folder, about which the server answers `folder`, and answers
    /// what else the engine reads for that. Returns the settled status.
    fn read_folder(&mut self, folder: &Value) -> pb::SyncStatus {
        let mut next = self.ask_folder();
        for _ in 0..12 {
            next = self.groups.serve_policies_proto(&self.server, next).0;
            if next.active_http_request_ids.is_empty() {
                return next;
            }
            next = self.serve_proto(folder, &next);
        }
        panic!("the read does not end: {next:?}");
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
    let settled = shared.read_folder(&served(&folder));
    let read = last_remote_workflow_result(&settled);
    assert!(read.ok, "{read:?}");
    assert_eq!(read.operation, "readFolderAccess");
    let data = parse_workflow_data_json(read);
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
    let settled = shared.read_folder(&without_bob(&folder));
    let read = last_remote_workflow_result(&settled);
    assert!(!read.ok, "{read:?}");
    assert_eq!(read.data_json, None, "{read:?}");
    let refused = (
        "container.destination.verify".to_owned(),
        Some(CONTAINER_ID.to_owned()),
    );
    assert_eq!(shared.incidents(), [refused], "{read:?}");
}

pub(super) fn assert_unavailable_and_http_refusal(
    shared: &mut Shared,
    mut ask: impl FnMut(&mut Shared) -> pb::SyncStatus,
    id_key: &str,
    id_val: &str,
    failure_code: &str,
) {
    for status in [403, 404] {
        let answer = json!({
            "bundles": {},
            "omittedBundles": [],
            "policyEvidenceByOrganization": {},
            "results": [{
                id_key: id_val,
                "failure": { "status": status, "code": failure_code, "error": "no" },
            }],
        });
        let (id, ..) = find_proto_http(&ask(shared)).unwrap();
        let Groups { host, state, .. } = &mut shared.groups;
        let settled = deliver_http_json_proto(host, state, id, 200, &answer);
        let read = last_remote_workflow_result(&settled);
        assert!(read.ok, "{read:?}");
        assert_eq!(
            parse_workflow_data_json(read),
            json!({ "status": "unavailable" })
        );

        let (id, ..) = find_proto_http(&ask(shared)).unwrap();
        let Groups { host, state, .. } = &mut shared.groups;
        let refusal = json!({ "error": "no", "code": "forbidden" });
        let settled = deliver_http_json_proto(host, state, id, status, &refusal);
        let read = last_remote_workflow_result(&settled);
        assert!(!read.ok, "{read:?}");
        assert_eq!(read.status, Some(status));
    }
    assert_eq!(shared.incidents(), []);
}

fn deliver_aborted_read(
    shared: &mut Shared,
    asked: &pb::SyncStatus,
    response: &Value,
) -> pb::RemoteWorkflowResult {
    let (id, ..) = find_proto_http(asked).unwrap();
    let Groups { host, state, .. } = &mut shared.groups;
    let settled = deliver_http_json_proto(host, state, id, 200, response);
    let read = last_remote_workflow_result(&settled).clone();
    assert!(!read.ok, "{read:?}");
    read
}

pub(super) fn assert_aborts_on_session_change(
    shared: &mut Shared,
    asked: &pb::SyncStatus,
    response: &Value,
) {
    let engine = &mut shared.groups.state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = BOB_ID.to_owned();
    engine.replace_session_snapshot(Some(other));
    let read = deliver_aborted_read(shared, asked, response);
    assert!(read.error.as_deref().unwrap().contains("user changed"));
}

pub(super) fn assert_aborts_on_org_pause(
    shared: &mut Shared,
    asked: &pb::SyncStatus,
    response: &Value,
) {
    crate::test_host::set_org_sync_pause_proto(
        &shared.groups.host,
        &mut shared.groups.state,
        ORG_ID,
        true,
    );
    let read = deliver_aborted_read(shared, asked, response);
    assert_eq!(
        read.error_code.as_deref(),
        Some("org_sync_paused"),
        "{read:?}"
    );
}

#[test]
fn a_folder_that_the_server_does_not_hand_out_is_told_from_a_failure() {
    let mut shared = Shared::new();
    assert_unavailable_and_http_refusal(
        &mut shared,
        Shared::ask_folder,
        "containerId",
        CONTAINER_ID,
        "container_unavailable",
    );
}

/// The server collects the history of a folder first, and says so until it has it.
#[test]
fn a_folder_that_the_server_still_prepares_is_asked_for_again() {
    let mut shared = Shared::new();
    let mut next = assert_preparation_retries_and_renews_token(&mut shared, Shared::ask_folder);
    let folder = served(&shared.projection);
    next = shared.serve_proto(&folder, &next);
    let read = shared.groups.serve_policies_proto(&shared.server, next).0;
    assert!(last_remote_workflow_result(&read).ok, "{read:?}");
}

#[test]
fn a_folder_read_never_answers_another_users_session() {
    let mut shared = Shared::new();
    let asked = shared.ask_folder();
    let folder = served(&shared.projection);
    assert_aborts_on_session_change(&mut shared, &asked, &folder);
}

#[test]
fn a_folder_read_stops_if_its_organization_is_paused_meanwhile() {
    let mut shared = Shared::new();
    let asked = shared.ask_folder();
    let folder = served(&shared.projection);
    assert_aborts_on_org_pause(&mut shared, &asked, &folder);
}

/// Nothing can be checked before live sync has started. The SDK knows this refusal by its
/// text, and waits.
#[test]
fn a_folder_read_needs_live_sync() {
    assert_read_requires_live_sync(&crate::test_host::read_access_req(false, CONTAINER_ID));
}
