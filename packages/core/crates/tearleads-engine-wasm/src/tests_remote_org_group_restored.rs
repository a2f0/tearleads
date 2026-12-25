//! The policies of an organization after a backup is restored. The restore takes none
//! of them from the file, so that a file cannot name the keys of a group.

use tearleads_client::ports::SqlQuery;
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_client::repos::restored_checkpoints::RESTORED_CHECKPOINT_CONTRADICTED;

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

fn waiting_changes(host: &NativeCallbackHost) -> usize {
    let query = SqlQuery {
        sql: r#"SELECT 1 FROM "principal_mutation_journal""#.to_owned(),
        bindings: Vec::new(),
    };
    let rows = HostStoragePort::new(host).exec(&query);
    rows.unwrap().rows.len()
}

/// The page reads the policies and tries again when the refusal says "stale".
#[test]
fn a_group_change_right_after_a_restore_waits_for_the_policies() {
    let (mut groups, server) = with_a_custom_group();
    restored(&mut groups);
    assert_eq!(stored(&groups.host), [None, None]);

    let refused = groups.ask("addUserToGroup", &add_bob());
    assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
    let result = &refused["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{refused}");
    assert!(result.to_string().contains("missing or stale"), "{refused}");
    assert_eq!(waiting_changes(&groups.host), 0);

    let nobody = gen_keys(0xb1);
    for group in [ADMIN_GRP, MEMBER_GRP, GROUP_ID] {
        let read = load_history(&mut groups, &server, &nobody, group, &Value::Null);
        assert_eq!(read["ok"], true, "{read}");
    }
    let added = groups.commit("addUserToGroup", &add_bob()).body;
    let members = added["groupPolicy"]["projection"].as_array().unwrap();
    assert!(members.iter().any(|member| member["userId"] == BOB_ID));
    let incidents = list_security_incidents(&mut HostStoragePort::new(&groups.host), 10);
    assert_eq!(incidents.unwrap(), []);
}

/// Anybody can have written the file. If the server tells a new device something else,
/// the device follows the server, and records that the two disagree.
#[test]
fn a_new_device_follows_the_server_if_a_file_says_something_else() {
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
        assert_eq!(restored.unwrap(), None);

        let nobody = gen_keys(0xb1);
        let read = load_history(&mut device, &server, &nobody, MEMBER_GRP, &Value::Null);
        assert_eq!(read["ok"], true, "{read}");
        let storage = &mut HostStoragePort::new(&device.host);
        let kept = get_current_principal_policy_bundle(storage, "group", MEMBER_GRP);
        assert!(kept.unwrap().is_some());
        let incidents = list_security_incidents(storage, 10).unwrap();
        assert_eq!(incidents.len(), usize::from(!fits), "{incidents:?}");
        for incident in incidents {
            assert_eq!(incident.operation, RESTORED_CHECKPOINT_CONTRADICTED);
            assert_eq!(incident.object_id.as_deref(), Some(MEMBER_GRP));
        }
    }
}
