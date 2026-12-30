//! A group is created by a request that says only its name. The engine reads the other
//! groups and the folder whose key seals the name, and refuses a name that is taken.

use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_engine::admin::group_metadata::{GroupMetadataKey, decrypt_group_metadata};
use tearleads_engine::blobs::PureRustBulkCrypto;

use super::removal::with_bob_in_admins;
use super::*;
use crate::documents::tests_child_projection_fixtures::{ROOT_CONTAINER_KEK, Reader};

/// The new group, and the one that another admin makes.
const NEW_ID: &str = "12121212-1212-4212-8212-121212121212";
const THEIR_ID: &str = "34343434-3434-4434-8434-343434343434";

/// What the page asks for. It has read nothing.
fn group_named(group_id: &str, name: &str) -> Value {
    json!({
        "groupId": group_id, "name": name,
    })
}

impl SharedFolder {
    /// This device holds the folder `id`. The role `stored` is its own, and `claimed` is the
    /// one that a listing gives it.
    fn holds(&self, id: &str, stored: Option<&str>, claimed: Option<&str>) {
        store_folder(&self.groups.host, id, None, stored);
        let mut storage = HostStoragePort::new(&self.groups.host);
        save_container_role_claim(&mut storage, id, claimed).unwrap();
    }

    /// Asks for a group by its name.
    fn create_plainly(&mut self, group_id: &str, name: &str) -> (Vec<Value>, Value) {
        let asked = self
            .groups
            .ask_plainly("createGroup", &group_named(group_id, name));
        self.answer_reads(asked)
    }

    /// Why no group is created. The folders that the engine read come first.
    fn refused_creation(&mut self) -> (Vec<Value>, String) {
        let (folders, done) = self.create_plainly(NEW_ID, "Book Club");
        assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
        let why = done["lastWorkflowResult"]["error"].as_str();
        (folders, why.unwrap().to_owned())
    }

    /// The name that `body` seals for the new group.
    fn sealed_name(&self, body: &Value) -> String {
        let payload = &body["initialGroupPolicy"]["encryptedPayload"];
        let key = GroupMetadataKey {
            organization_id: ORG_ID,
            container_id: FOLDER_ID,
            container_key_epoch_id: &self.groups.folder.key_epoch_id,
            key_material: &ROOT_CONTAINER_KEK,
        };
        let sealed = payload["ciphertext"].as_str().unwrap();
        decrypt_group_metadata(&PureRustBulkCrypto, &key, NEW_ID, sealed).unwrap()
    }
}

/// A signed-in device that knows where the organization keeps its group names.
pub(super) fn with_the_names_folder() -> SharedFolder {
    let shared = signed_in();
    shared.holds(FOLDER_ID, Some(&metadata_slot(ORG_ID)), None);
    shared
}

/// A signed-in device that has not listed the folder.
fn without_the_names_folder() -> SharedFolder {
    let shared = signed_in();
    let forget = format!(r#"DELETE FROM "containers" WHERE id = '{FOLDER_ID}';"#);
    run_sql(&shared.groups.host, &forget);
    shared
}

/// The request for a group that `step` ends with.
fn requested(step: &Value) -> Change {
    let (id, method, url, body) = first_http(step);
    assert_eq!(method, "POST", "{url}");
    assert!(url.ends_with("/groups"), "{url}");
    Change { id, url, body }
}

/// Another admin creates a group, and the server has it before this device's next change.
pub(super) fn made_by_another_admin(shared: &mut SharedFolder, name: &str) -> Change {
    let (_, step) = shared.create_plainly(THEIR_ID, name);
    let theirs = requested(&step);
    let _ = shared.refuse(&theirs, 403, Some("forbidden"));
    theirs
}

/// All of them are read, as the new name has to differ from theirs. That takes a run of its own.
#[test]
fn a_group_is_named_after_many_others_were_read() {
    let mut shared = with_the_names_folder();
    shared.add_unread_groups(20);
    let (folders, done) = shared.create_plainly(NEW_ID, "Team 7");
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "continue", "{done}");
    assert!(folders.is_empty(), "{folders:?}");
    assert_eq!(shared.known_of_deleter.len(), 0);

    let (_, done) = shared.create_plainly(NEW_ID, "Team 7");
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "name_in_use", "{done}");
}

#[test]
fn a_group_is_created_without_anything_from_the_page() {
    let mut shared = with_the_names_folder();
    let (folders, step) = shared.create_plainly(NEW_ID, " Book Club ");
    assert_eq!(folders, [FOLDER_ID]);
    let change = requested(&step);
    assert_eq!(shared.sealed_name(&change.body), "Book Club");
    assert!(!change.body.to_string().contains("Book Club"));

    let head = head_json(&change.body["initialGroupPolicy"]);
    let answer = json!({
        "organizationPolicy": receipt(&change.body["organizationPolicy"]),
        "group": { "groupId": NEW_ID, "currentState": { "stateHash": head["stateHash"] } },
    });
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, change.id, 200, &answer);
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "committed", "{done}");
    assert_eq!(data["groupHead"], head);
    assert_eq!(shared.incidents(), 0);
}

/// No list of the server's says which names there are.
#[test]
fn a_name_that_another_group_has_is_refused() {
    for name in [
        "Family Care",
        " family   CARE ",
        "\u{ff26}amily Care",
        "Admins",
        "members",
    ] {
        let mut shared = with_the_names_folder();
        let (_, done) = shared.create_plainly(NEW_ID, name);
        assert_eq!(done["activeHttpRequestIds"], json!([]), "{name}: {done}");
        let data = &done["lastWorkflowResult"]["data"];
        assert_eq!(data["outcome"], "name_in_use", "{name}: {done}");
    }
}

/// The server lists the folders, and could name one that it wants the name to be sealed for.
#[test]
fn a_folder_that_admins_do_not_list_is_not_asked_for() {
    let slot = metadata_slot(ORG_ID);
    let mut shared = without_the_names_folder();
    shared.holds(OTHER_ID, Some(&slot), Some(&slot));
    shared.holds(FOLDER_ID, None, Some(&slot));
    let (folders, step) = shared.create_plainly(NEW_ID, "Book Club");
    assert_eq!(folders, [FOLDER_ID]);
    let change = requested(&step);
    assert_eq!(shared.sealed_name(&change.body), "Book Club");
}

#[test]
fn a_folder_that_others_open_too_seals_no_name() {
    let mut shared = with_the_names_folder();
    let actor = live_actor(&shared.groups.fx.alice, ORG_ID);
    let bob = live_actor(&shared.groups.fx.bob, ORG_ID).target;
    let host = &shared.groups.host;
    shared.groups.folder = names::metadata_folder(host, &actor, &[Reader::Admin(&bob)]);
    let (_, why) = shared.refused_creation();
    assert!(
        why.contains("not shared with Admins and Members alone"),
        "{why}"
    );
}

#[test]
fn a_device_without_the_names_folder_creates_no_group() {
    let mut shared = without_the_names_folder();
    let (folders, why) = shared.refused_creation();
    assert_eq!(folders, [""; 0]);
    assert!(why.contains("does not know"), "{why}");
}

/// Two admins create a group at once. The second one is asked again only if the names differ.
#[test]
fn a_creation_starts_over_with_the_newer_directory() {
    for (theirs, taken) in [("Chess", false), ("book club", true)] {
        let mut shared = with_the_names_folder();
        let made = made_by_another_admin(&mut shared, theirs);
        let (_, step) = shared.create_plainly(NEW_ID, "Book Club");
        let first = requested(&step);
        shared.server_accepts(&made);
        let next = shared.refuse(&first, 409, None);
        let (_, end) = shared.answer_reads(next);
        if taken {
            let data = &end["lastWorkflowResult"]["data"];
            assert_eq!(data["outcome"], "name_in_use", "{end}");
            continue;
        }
        let second = requested(&end);
        assert_ne!(second.id, first.id);
        assert_eq!(shared.sealed_name(&second.body), "Book Club");
        let directory = |change: &Change| {
            let version = &change.body["organizationPolicy"]["state"]["version"];
            version.as_u64().unwrap()
        };
        assert_eq!(directory(&second), directory(&first) + 1);
    }
}

/// The directory's key is wrapped for every admin. Bob renews his after this device has read
/// of it, and the server refuses what is wrapped for the older one.
#[test]
fn a_creation_is_repeated_with_the_newer_key_of_an_admin() {
    let mut shared = with_bob_in_admins();
    shared.holds(FOLDER_ID, Some(&metadata_slot(ORG_ID)), None);
    let bob = bobs_keys();
    shared.server_knows(BOB_ID, &bob);
    let (_, step) = shared.create_plainly(NEW_ID, "Book Club");
    let first = requested(&step);
    let devices = bob.renewed_key(BOB_ID, bob.epoch_secret[0]);
    let newest = key_in(&devices);
    assert_ne!(
        *wrapped_for(&first.body["organizationPolicy"], BOB_ID),
        newest
    );

    let second = shared.refuse_older_keys(&first, &[BOB_ID], devices);
    assert_eq!(
        *wrapped_for(&second.body["organizationPolicy"], BOB_ID),
        newest
    );
    assert_eq!(second.body["groupId"], NEW_ID);
    assert_eq!(shared.sealed_name(&second.body), "Book Club");
}
