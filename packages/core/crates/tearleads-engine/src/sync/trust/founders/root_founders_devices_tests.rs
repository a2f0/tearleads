//! The devices of somebody who signed the policy of an organization.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use crate::admin::tests::admin_shared_org_rotation_history_fixtures::device_signer;
use crate::sync::held_people_fixtures::has_seen_other_devices;
use crate::sync::trust::organization_admins_folder_fixtures::founded_with;

use super::*;

/// Carol made every folder with her root key, and signed the policy of [`ORG_ID`] with a
/// device. This device has seen other devices of hers than the server shows, which may say
/// that she has none.
#[test]
fn a_second_history_refuses_only_the_folders_of_the_organization_that_it_signed() {
    for (is_withheld, code) in [
        (false, KeyingVerificationCode::Equivocation),
        (true, KeyingVerificationCode::Rollback),
    ] {
        refuses_only_what_carols_device_signed(is_withheld, code);
    }
}

fn refuses_only_what_carols_device_signed(is_withheld: bool, code: KeyingVerificationCode) {
    let mut device = Device::new("founder-devices");
    let carol = &device.people[1];
    let mut rng = TestRng(92);
    let [admins, members] =
        [ADMIN_GRP, MEMBER_GRP].map(|id| init_group(&mut rng, &carol.root_signer(), id, carol));
    let name = carol.device_signer_id();
    let signer = device_signer(carol, &name);
    let policy = founded_with(&signer, carol, ORG_ID, [&admins.head, &members.head]);
    let pin = carol.pin(IdentityPinProvenance::Observed);
    device
        .server
        .register_policy("organization", ORG_ID, &[&policy]);
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let own = device.root_by(&device.alice, OTHER_ORG, DUES);
    let club = device.root_by(&device.carol, OTHER_ORG, CLUB);

    let _ = upsert_trusted_user_identity_pin(&mut device.db, &pin).unwrap();
    has_seen_other_devices(&mut device.db, CAROL);
    if is_withheld {
        let _ = device.server.device_states.remove(CAROL).unwrap();
    }

    device
        .read(&[&own, &work, &club], Policies::Served)
        .unwrap();
    assert!(device.knows(OTHER_ORG, DUES) && device.knows(OTHER_ORG, CLUB));
    assert!(!device.knows(ORG_ID, WORK));

    let read = device.read(&[&work, &club], Policies::Served);
    assert_refused("devices", read, code);
    assert!(!device.knows(ORG_ID, WORK));
    let incidents = list_security_incidents(&mut device.db, 10).unwrap();
    let mut seen: Vec<_> = incidents
        .into_iter()
        .map(|it| (it.code, it.object_id))
        .collect();
    seen.dedup();
    assert_eq!(seen, [(code.as_str().to_owned(), Some(CAROL.to_owned()))]);
}
