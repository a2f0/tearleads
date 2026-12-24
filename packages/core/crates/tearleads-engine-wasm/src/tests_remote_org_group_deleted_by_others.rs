//! A deleted folder whose proof is from an admin whom this device has not met. The device
//! reads who that is in the middle of the change, which starts over after each answer.

use tearleads_engine::sync::mutations::ContainerShareRecipient;

use super::*;

const CAROL_ID: &str = "77777777-7777-4777-8777-777777777777";

/// Carol was made an admin of the folder, and has deleted it.
fn deleted_by_carol() -> SharedFolder {
    let mut shared = SharedFolder::new();
    // She signs with one key, and what is sealed for her opens with that of her device.
    let (root, device) = (gen_keys(0xC1), gen_keys(0xC9));
    let (devices, device_hash) = root.first_device(CAROL_ID, device.epoch_secret[0]);
    let identity = root.identity(CAROL_ID);
    let keys = TestKeys {
        verify_key: root.verify_key,
        sign_key: root.sign_key,
        signing_fp: root.signing_fp,
        device_hash,
        ..device
    };
    let mut carol = live_actor(&keys, ORG_ID);
    CAROL_ID.clone_into(&mut carol.author.signer_user_id);
    CAROL_ID.clone_into(&mut carol.target.user_id);
    let as_admin = ContainerShareRecipient::User {
        target: &carol.target,
        access_level: "admin",
    };
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let folder = shared
        .groups
        .shared_further(&shared.folder, &as_admin, &alice);
    shared.folder = folder;
    shared.deleter = carol;
    shared.known_of_deleter = BTreeMap::from([
        (format!("/auth/user-identity/{CAROL_ID}"), identity),
        (format!("/auth/device-states/{CAROL_ID}"), devices),
    ]);
    shared.refusal = GONE;
    shared
}

#[test]
fn the_admin_who_deleted_the_folder_may_be_new_to_this_device() {
    let mut shared = deleted_by_carol();
    let asked = shared.groups.ask("addUserToGroup", &add_bob());
    let change = shared.next_change(asked);
    let policy = &shared.accept(&change, &[])["groupPolicy"];
    assert_eq!(policy["containerMutations"], json!([]));
    assert_eq!(policy["grants"], json!([write_grant()]));
    // Each was read, and only once.
    assert_eq!(shared.known_of_deleter.len(), 0);
    assert_eq!(shared.incidents(), 0);

    // The next change knows her. If it asked again, the server would have no answer.
    let asked = shared.groups.ask("removeUserFromGroup", &remove_bob());
    let _ = shared.next_change(asked);
}
