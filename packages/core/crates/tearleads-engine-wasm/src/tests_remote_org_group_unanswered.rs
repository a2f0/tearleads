//! A group change whose answer never came, for example because the app was closed first. It
//! is saved before it is sent, so the app can send it again and learn what became of it.

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::local_sync_notices::list_local_sync_notices;
use tearleads_client::repos::principal_policy::{
    PrincipalMutationJournalRow, claim_principal_mutation_journal,
    get_current_principal_policy_bundle, get_principal_mutation_journal,
};

use super::*;
use crate::commands_remote_org_group_keys::adopt_committed_groups;
use crate::tests_remote_auth_ops::{call_raw, start_app};
use crate::tests_sync_credentials_device::run_sql;

const REFUSED: &str = "because the server refused it. Look at the group and try again.";
const SECOND: &str = "because another change came first. Look at the group and try again.";

/// The changes that are saved on this device.
fn saved_rows(groups: &Groups) -> Vec<PrincipalMutationJournalRow> {
    let sql = r#"SELECT scope_id FROM "principal_mutation_journal""#.to_owned();
    let query = SqlQuery {
        sql,
        bindings: Vec::new(),
    };
    let mut storage = HostStoragePort::new(&groups.host);
    let found = storage.exec(&query).unwrap().rows;
    let of = |row: &SqlRow| match row.columns.get("scope_id") {
        Some(SqlValue::Text(id)) => get_principal_mutation_journal(&mut storage, id),
        other => panic!("{other:?}"),
    };
    found
        .iter()
        .map(of)
        .map(|row| row.unwrap().unwrap())
        .collect()
}

fn saved(groups: &Groups) -> usize {
    saved_rows(groups).len()
}

/// What the user was told.
fn told(groups: &Groups) -> Vec<String> {
    let notices = list_local_sync_notices(&mut HostStoragePort::new(&groups.host)).unwrap();
    notices.into_iter().map(|notice| notice.message).collect()
}

/// The name that the user knows Bob by. The engine knows the group's, as it created it.
fn name_them(groups: &Groups) {
    run_sql(
        &groups.host,
        &format!(
            r#"INSERT INTO "organization_read_model_groups"
                 (organization_id, group_id, sort_order, name, created_at, is_builtin)
               VALUES ('{ORG_ID}', '{GROUP_ID}', 0, '', '{NOW_ISO}', 0);"#
        ),
    );
    run_sql(
        &groups.host,
        &format!(
            r#"INSERT INTO "contact_projection" (local_id, nickname, user_id, updated_at)
               VALUES ('contact-1', 'Bob', '{BOB_ID}', '{NOW_ISO}');"#
        ),
    );
}

/// Alice's organization with its group, which Bob is in from the second change on, and
/// the states of the organization so far.
fn after(changes: usize) -> (Groups, Vec<Value>) {
    let mut groups = Groups::new();
    name_them(&groups);
    let mut states = vec![groups.fx.directory.clone()];
    if changes > 0 {
        states.push(groups.create().body["organizationPolicy"].clone());
    }
    if changes > 1 {
        let added = groups.commit("addUserToGroup", &add_bob());
        states.push(added.body["organizationPolicy"].clone());
    }
    (groups, states)
}

/// Asks for a change up to its request: the ID, the method and the body.
fn ask_for(groups: &mut Groups, operation: &str, change: &Value) -> (u64, String, Value) {
    let asked = match operation {
        "setGrant" => groups.ask_for_grant(),
        _ => groups.ask(operation, change),
    };
    let (id, method, _, body) = first_http(&asked);
    (id, method, body)
}

fn recovery(groups: &Groups) -> Value {
    let key = encode_canonical_base64(&groups.fx.alice.verify_key);
    json!({
        "signingPublicKeyBase64": key,
        "signers": [{ "userId": USER_ID, "signingPublicKeyBase64": key }],
    })
}

/// Opens the app again, which sends the saved change once more. The server answers with
/// `status`. Then it shows `history`, or fails if there is none.
fn send_again(groups: &mut Groups, status: u16, history: Option<&[Value]>) -> (Value, Value) {
    groups.state = start_app(&groups.host, USER_ID, true);
    let recover = recovery(groups);
    let (id, _, sent) = ask_for(groups, "policyJournalRecover", &recover);
    let (server, _) = setup_sync(true);
    for policy in history.unwrap_or_default() {
        cache_policy(&server, policy);
    }
    let refusal = json!({ "error": "no" });
    let Groups { host, state, .. } = groups;
    let mut next = deliver_json(host, state, id, status, &refusal);
    while next["activeHttpRequestIds"] != json!([]) {
        let (id, _, url, _) = first_http(&next);
        let of_organization = format!("/principals/organization/{ORG_ID}/policy");
        assert!(url.contains(&of_organization), "{url}");
        next = match history {
            Some(_) => deliver_json(host, state, id, 200, &served_policy(&server, ORG_ID)),
            None => deliver_json(host, state, id, 500, &refusal),
        };
    }
    let result = &next["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{next}");
    (sent, result["data"]["outcome"].clone())
}

/// The server's answer that the change of `body` was made.
fn receipts(body: &Value) -> Value {
    ["memberPolicy", "groupPolicy", "organizationPolicy"]
        .into_iter()
        .filter(|name| body[name].is_object())
        .map(|name| (name.to_owned(), receipt(&body[name])))
        .collect()
}

#[test]
fn a_change_is_saved_before_it_is_sent() {
    let bob = json!({ "userId": BOB_ID });
    for (changes, operation, what) in [
        (0, "createGroup", "Creating a group"),
        (1, "addUserToGroup", "Adding Bob to Family Care"),
        (2, "removeUserFromGroup", "Removing Bob from Family Care"),
        (1, "setGrant", "Sharing a folder with Family Care"),
        (1, "deleteGroup", "Deleting Family Care"),
    ] {
        let (mut groups, states) = after(changes);
        let change = match operation {
            "createGroup" => create(&[&groups.folder]),
            "addUserToGroup" => add_bob(),
            _ => bob.clone(),
        };
        let (_, method, body) = ask_for(&mut groups, operation, &change);
        assert_ne!(method, "GET", "{operation}");
        assert_eq!(saved(&groups), 1, "{operation}");

        let (sent, outcome) = send_again(&mut groups, 403, Some(&states));
        assert_eq!(sent, body, "{operation}");
        assert_eq!(outcome, "settled");
        assert_eq!(saved(&groups), 0, "{operation}");
        assert_eq!(told(&groups), [format!("{what} was not done, {REFUSED}")]);
    }
}

/// Alice may be no administrator any more, and is refused for that. The change stands.
#[test]
fn a_change_that_was_made_is_not_reported_as_not_made() {
    for status in [403, 404, 409] {
        let (mut groups, mut states) = after(1);
        let (.., body) = ask_for(&mut groups, "addUserToGroup", &add_bob());
        states.push(body["organizationPolicy"].clone());

        let (_, outcome) = send_again(&mut groups, status, Some(&states));
        assert_eq!(outcome, "settled", "{status}");
        assert_eq!((saved(&groups), told(&groups)), (0, Vec::new()));
    }
}

#[test]
fn a_change_whose_place_is_taken_was_not_made() {
    let (mut groups, mut states) = after(1);
    // What somebody else makes of the same state.
    let (id, _, other) = ask_for(&mut groups, "deleteGroup", &json!({}));
    let Groups { host, state, .. } = &mut groups;
    let _ = deliver_json(host, state, id, 403, &json!({ "error": "no" }));
    // This refusal was the first answer, so there is nothing to find out.
    assert_eq!((saved(&groups), told(&groups)), (0, Vec::new()));
    states.push(other["organizationPolicy"].clone());

    let _ = ask_for(&mut groups, "addUserToGroup", &add_bob());
    let (_, outcome) = send_again(&mut groups, 409, Some(&states));
    assert_eq!(outcome, "settled");
    assert_eq!(saved(&groups), 0);
    let message = format!("Adding Bob to Family Care was not done, {SECOND}");
    assert_eq!(told(&groups), [message]);
}

#[test]
fn a_change_stays_saved_while_nobody_knows() {
    let (mut groups, states) = after(1);
    let (.., body) = ask_for(&mut groups, "addUserToGroup", &add_bob());
    for (status, history) in [
        (503, Some(&states[..])),
        (429, Some(&states[..])),
        (403, None),
    ] {
        let (sent, outcome) = send_again(&mut groups, status, history);
        assert_eq!(sent, body);
        assert_eq!(outcome, "outcome_unknown", "{status}");
        assert_eq!((saved(&groups), told(&groups)), (1, Vec::new()));
    }
}

/// The page may ask for the next change, or for the saved one again, while the first is
/// still on its way.
#[test]
fn a_second_change_leaves_the_first_one_saved() {
    let (mut groups, _) = after(1);
    let (id, _, body) = ask_for(&mut groups, "addUserToGroup", &add_bob());
    let first = saved_rows(&groups);
    assert_eq!(first.len(), 1);
    let recover = recovery(&groups);
    for (operation, change) in [
        ("deleteGroup", &json!({})),
        ("policyJournalRecover", &recover),
    ] {
        let asked = groups.request(operation, change);
        let Groups { host, state, .. } = &mut groups;
        let refused = call_raw(host, state, "remoteOrgWorkflow", &asked);
        assert_eq!(refused["code"], "sync_http_busy", "{operation}: {refused}");
        assert_eq!(saved_rows(&groups), first, "{operation}");
    }
    let done = deliver_json(&groups.host, &mut groups.state, id, 200, &receipts(&body));
    let outcome = &done["lastWorkflowResult"]["data"]["outcome"];
    assert_eq!(outcome, "committed", "{done}");
    assert_eq!((saved(&groups), told(&groups)), (0, Vec::new()));
}

/// An ID in place of a name says nothing to the user.
#[test]
fn a_name_that_is_not_on_this_device_is_left_out() {
    let (mut groups, states) = after(1);
    run_sql(&groups.host, r#"DELETE FROM "contact_projection";"#);
    run_sql(&groups.host, r#"DELETE FROM "organization_group_names";"#);
    let _ = ask_for(&mut groups, "addUserToGroup", &add_bob());
    let _ = send_again(&mut groups, 403, Some(&states));
    let message = format!("Adding a person to a group was not done, {REFUSED}");
    assert_eq!(told(&groups), [message]);
}

/// Something else changed the policies while the request was on its way, so the engine
/// cannot go on with it. Only a refusal says that the change was not made.
#[test]
fn a_change_that_cannot_go_on_stays_saved_unless_it_was_refused() {
    for (status, kept) in [(200, 1), (503, 1), (404, 1), (408, 1), (429, 1), (409, 0)] {
        let (mut groups, _) = after(1);
        let (id, ..) = ask_for(&mut groups, "addUserToGroup", &add_bob());
        let newer = "c".repeat(64);
        let _ = advance_principal_policy_checkpoint(
            &mut HostStoragePort::new(&groups.host),
            "group",
            GROUP_ID,
            ORG_ID,
            9,
            &newer,
            NOW_ISO,
        )
        .unwrap();
        let Groups { host, state, .. } = &mut groups;
        let done = deliver_json(host, state, id, status, &json!({ "error": "no" }));
        let code = done["lastWorkflowResult"]["errorCode"].as_str().unwrap();
        assert!(code.starts_with("replay_diverged"), "{done}");
        assert_eq!(saved(&groups), kept, "{status}");
    }
}

/// Someone may have undone the change since. The late answer says that it was made, and
/// not that it still stands. Bob stays in Members, whose policy would refuse the answer
/// before the two that are older.
#[test]
fn a_late_answer_does_not_put_an_older_state_back() {
    let (mut groups, _) = after(2);
    let bob = json!({ "userId": BOB_ID });
    let (id, _, body) = ask_for(&mut groups, "removeUserFromGroup", &bob);
    assert!(body["memberPolicy"].is_null());
    let unanswered = saved_rows(&groups).remove(0);
    let answer = receipts(&body);
    let _ = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
    let _ = groups.commit("addUserToGroup", &add_bob());

    // As on an install that never got the first answer, and has read the newest state from
    // the server. So it has no copy of the older one to compare a late answer with.
    run_sql(
        &groups.host,
        r#"DELETE FROM "principal_policy_bundles" WHERE is_current = 0;"#,
    );
    let mut storage = HostStoragePort::new(&groups.host);
    claim_principal_mutation_journal(&mut storage, &unanswered).unwrap();
    let held = |groups: &Groups| {
        let mut storage = HostStoragePort::new(&groups.host);
        ["group", "organization"].map(|kind| {
            let id = if kind == "group" { GROUP_ID } else { ORG_ID };
            let held = get_current_principal_policy_bundle(&mut storage, kind, id);
            held.unwrap().unwrap().state_hash
        })
    };
    let newest = held(&groups);
    let recover = recovery(&groups);
    let (id, _, sent) = ask_for(&mut groups, "policyJournalRecover", &recover);
    assert_eq!(sent, body);
    let done = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
    assert_eq!(done["lastWorkflowResult"]["data"]["outcome"], "recovered");
    assert_eq!((saved(&groups), told(&groups)), (0, Vec::new()));
    assert_eq!(held(&groups), newest);

    // A key rotation stores the policies of the answer that it gets.
    let keys = CallerUnwrapKeys::default();
    let mut storage = HostStoragePort::new(&groups.host);
    adopt_committed_groups(&mut storage, None, &keys, ORG_ID, &body, &answer, NOW_ISO);
    assert_eq!(held(&groups), newest);
}

/// An install that was removed signs with another key when it is enrolled again, and so
/// does another user.
#[test]
fn a_saved_change_is_not_sent_for_another_key() {
    let (mut groups, _) = after(1);
    let _ = ask_for(&mut groups, "addUserToGroup", &add_bob());
    let other = &groups.fx.bob;
    let asked = json!({
        "signingPublicKeyBase64": encode_canonical_base64(&other.verify_key),
        "scope": {
            "identityTrustDomain": "https://api.tearleads.test",
            "organizationId": ORG_ID,
            "userId": USER_ID,
            "signingFingerprint": other.signing_fp,
        },
    });
    groups.state = start_app(&groups.host, USER_ID, true);
    let done = groups.ask("policyJournalRecover", &asked);
    assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
    let outcome = &done["lastWorkflowResult"]["data"]["outcome"];
    assert_eq!(outcome, "nothing_pending");
    assert_eq!(saved(&groups), 1);
}
