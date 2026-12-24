//! The policies of an organization after a backup is restored. The restore takes none
//! of them from the file, so that a file cannot name the keys of a group.

use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};

use super::*;
use crate::tests_session_root_answers::restored_backup::BackupFile;

const POLICIES: &str = "principal_policy_bundles";

/// Restores the device's own backup, and starts the app again as the page does.
fn restored(device: &mut Groups) {
    let file = BackupFile::of(&device.host).with(&device.host, POLICIES);
    file.restore_onto(&device.host);
    device.state = start_app(&device.host, USER_ID, true);
    device.install_credentials();
}

/// The engine asks the server for all of them, as the device has none.
#[test]
fn a_group_change_right_after_a_restore_reads_the_policies() {
    let (mut groups, server) = with_a_custom_group();
    restored(&mut groups);
    assert_eq!(stored(&groups.host), [None, None]);

    groups.know_everybody();
    let names = projection_batch(ORG_ID, &[&groups.folder]);
    let asked = groups.ask_plainly("addUserToGroup", &add_bob());
    let asked = groups.answer_first_reads(Some(&server), &names, asked);
    let added = groups.accept(&asked).body;
    let members = added["groupPolicy"]["projection"].as_array().unwrap();
    assert!(members.iter().any(|member| member["userId"] == BOB_ID));
    let incidents = list_security_incidents(&mut HostStoragePort::new(&groups.host), 10);
    assert_eq!(incidents.unwrap(), []);
}

/// A device that has met nobody yet takes over how far the file has read. A server that
/// tells it something else is refused, whichever of the two is wrong.
#[test]
fn a_new_device_accepts_only_a_history_that_continues_the_file() {
    let (_, server) = with_a_custom_group();
    let honest = served_policy(&server, MEMBER_GRP)["currentState"]["stateHash"].clone();
    let honest = honest.as_str().unwrap().to_owned();
    for (hash, fits) in [(honest, true), ("e".repeat(64), false)] {
        let (elsewhere, _) = setup_sync(true);
        let storage = &mut HostStoragePort::new(&elsewhere);
        let _ = pin_principal_policy_owner(storage, "group", MEMBER_GRP, ORG_ID).unwrap();
        let _ = advance_principal_policy_checkpoint(
            storage, "group", MEMBER_GRP, ORG_ID, 1, &hash, NOW_ISO,
        )
        .unwrap();

        let mut device = Groups::new();
        (device.host, device.state) = setup_sync(true);
        BackupFile::of(&elsewhere).restore_onto(&device.host);
        let storage = &mut HostStoragePort::new(&device.host);
        let restored = get_principal_policy_checkpoint(storage, "group", MEMBER_GRP);
        let pin = restored.unwrap().unwrap().pin;
        assert!(matches!(pin, PrincipalPolicyPin::Pinned { state_hash, .. } if state_hash == hash));

        let nobody = gen_keys(0xb1);
        let read = load_history(&mut device, &server, &nobody, MEMBER_GRP, &Value::Null);
        assert_eq!(read["ok"], fits, "{read}");
        let storage = &mut HostStoragePort::new(&device.host);
        let kept = get_current_principal_policy_bundle(storage, "group", MEMBER_GRP);
        assert_eq!(kept.unwrap().is_some(), fits);
        let incidents = list_security_incidents(storage, 10).unwrap();
        assert_eq!(incidents.len(), usize::from(!fits), "{incidents:?}");
    }
}
