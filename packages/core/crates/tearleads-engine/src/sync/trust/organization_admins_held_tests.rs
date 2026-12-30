//! What a device holds when the server answers: an older policy of the organization,
//! or a group that somebody else founded.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};

use crate::admin::roster_vouching::RosterRecipientAdmission;
use crate::admin::tests::admin_roster_vouching_fixtures::{
    ADMIN_GRP, DAVE, MEMBER_GRP, RosterUser, init_group, run_verify,
};
use crate::test_support::TestRng;

use crate::sync::trust::organization_admins_tests::{Install, read_on_the_page_as};

/// Dave joined after this device last read the organization's policy, which it holds.
/// The list that the app asks from already has him.
#[test]
fn a_device_that_is_behind_finds_who_has_joined_since() {
    let mut install = Install::new("page-roster-behind", MEMBER_GRP);
    let alice = install.founder.pin(IdentityPinProvenance::Link);
    upsert_trusted_user_identity_pin(&mut install.db, &alice).unwrap();
    let joined = install.add(&[DAVE]);
    let dave = RosterUser::create(&mut TestRng(75), DAVE);
    install.server.register_user(&dave);
    install.server.requests.clear();
    let listed = Some(joined.head.state_hash.as_str());
    let (db, server) = (&mut install.db, &mut install.server);
    let found = run_verify(db, server, DAVE, Some(MEMBER_GRP), listed).unwrap();
    assert!(matches!(
        found,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    // What it holds is enough.
    let asked = install.server.requests.iter();
    let about = |path: &&String| path.starts_with("/principals/organization/");
    assert_eq!(asked.filter(about).count(), 0);
    let reported = install.reported();
    assert!(reported.is_empty(), "{reported:?}");
}

/// An earlier version stored a group that Eve founded herself. It cites nobody, and
/// the real group has moved on since.
#[test]
fn a_stored_group_with_another_founder_is_told_from_an_outdated_one() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        let mut install = Install::new("page-another-founder", group);
        install.on_a_new_device();
        let eve = &install.eve;
        let eves = init_group(&mut TestRng(91), &eve.root_signer(), group, eve);
        install.server.register_user(eve);
        install.server.register_policy("group", group, &[&eves]);
        let (db, server) = (&mut install.db, &mut install.server);
        let _ = read_on_the_page_as(db, server, &[eve], ("group", group), None).unwrap();
        let real = install.add(&[DAVE]);
        install.name_in_the_directory(&real);
        let refused = install.load(group, true).map(|_| ()).unwrap_err();
        assert!(
            format!("{refused:?}").contains("FalseGroupPolicy"),
            "{refused:?}"
        );
    }
}
