//! A device that has stored the organization's policy, and not yet one of its groups.

use tearleads_engine::admin::policy_mutations::compute_authored_policy_head;

use super::restart::with_groups;
use super::*;

/// Gives a changed state the hash that whoever signs it would give it.
pub(super) fn hash_again(state: &mut Value) -> String {
    let head = compute_authored_policy_head(&json!({ "state": state })).unwrap();
    state["stateHash"] = json!(head.state_hash);
    head.state_hash
}

/// The organization's policy names the group and Admins, so the read starts with Admins.
/// An earlier version stored a state of them from outside.
#[test]
fn a_false_state_of_admins_vouches_for_no_group() {
    let nobody = gen_keys(0xa1);
    let mut server = Groups::live();
    let _ = server.create();
    let mut device = with_groups(&server, &[ADMIN_GRP]);
    accept_from_outside(&device.host, &server.host, ADMIN_GRP);

    let refused = load_history(&mut device, &server.host, &nobody, GROUP_ID, &Value::Null);
    assert_eq!(refused["errorCode"], "false_group_policy", "{refused}");
    assert_reported(&device.host, ADMIN_GRP);
}
