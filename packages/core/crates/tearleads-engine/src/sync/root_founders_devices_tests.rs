//! The devices of somebody who signed the policy of an organization.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use crate::admin_shared_org_rotation_history_fixtures::device_signer;
use crate::sync::held_people_fixtures::has_seen_other_devices;
use crate::sync::organization_admins_folder_fixtures::founded_with;

use super::*;

/// Carol made every folder with her root key, and signed the policy of [`ORG_ID`] with a
/// device. This device has seen other devices of hers than the server shows.
#[test]
fn a_second_history_refuses_only_the_folders_of_the_organization_that_it_signed() {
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

    device
        .read(&[&own, &work, &club], Policies::Served)
        .unwrap();
    assert!(device.knows(OTHER_ORG, DUES) && device.knows(OTHER_ORG, CLUB));
    assert!(!device.knows(ORG_ID, WORK));

    let read = device.read(&[&work, &club], Policies::Served);
    assert_refused("devices", read, KeyingVerificationCode::Equivocation);
    assert!(!device.knows(ORG_ID, WORK));
    let incidents = list_security_incidents(&mut device.db, 10).unwrap();
    let mut codes: Vec<String> = incidents.into_iter().map(|it| it.code).collect();
    codes.dedup();
    assert_eq!(codes, ["equivocation"]);
}
