//! New keys for folders that are shared with a member by name.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::list_security_incidents;

use crate::admin::shared_org_rotation::KeyLookState;
use crate::admin::shared_org_rotation_refusals::{KeyHolder, KeyRefusal};
use crate::admin_roster_vouching_fixtures::RosterUser;
use crate::admin_shared_org_rotation_direct_fixtures::{CarolWithTwoDevices, FOLDER, OTHER_FOLDER};
use crate::admin_shared_org_rotation_fixtures::{
    BOB, CAROL, DAVE, Failure, MEMBER_GRP, Member, SharedOrg,
};
use crate::admin_shared_org_rotation_folder_fixtures::actor;
use crate::test_support::TestRng;

const REKEY: &str = "/containers/77777777-7777-4777-8777-777777777771/rekey";

/// Carol has removed her phone, and nobody has looked since.
fn after_a_removal(rng: &mut TestRng, folders: &[&str]) -> (CarolWithTwoDevices, SharedOrg) {
    let mut carol = CarolWithTwoDevices::create(rng);
    let mut org = carol.organization(rng);
    for id in folders {
        org.add_direct_folder(rng, id, &[&carol.carol]);
    }
    let devices = carol.remove_phone(rng);
    org.http.show_devices(CAROL, &devices);
    (carol, org)
}

fn kept_folders(refusals: &[KeyRefusal]) -> Vec<&str> {
    refusals.iter().filter_map(KeyRefusal::folder_id).collect()
}

fn kept_groups(refusals: &[KeyRefusal]) -> Vec<&str> {
    refusals.iter().filter_map(KeyRefusal::group_id).collect()
}

#[test]
fn a_folder_shared_by_name_gets_a_new_key_after_a_removal() {
    let mut rng = TestRng(151);
    let (_, mut org) = after_a_removal(&mut rng, &[FOLDER, OTHER_FOLDER]);

    assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
    assert_eq!(org.http.renewed_folders, [FOLDER, OTHER_FOLDER]);
    for id in [FOLDER, OTHER_FOLDER] {
        assert_eq!(org.http.folder_epoch(id, CAROL), 2);
        assert_eq!(org.http.folder_epoch(id, BOB), 1);
    }

    // The next look reads them again and finds nothing to do.
    assert_eq!(org.rotate_all(&mut rng), [""; 0]);
    assert_eq!(org.http.renewed_folders.len(), 2);
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert!(incidents.is_empty(), "{incidents:?}");
}

#[test]
fn a_folder_is_not_read_while_nobody_it_is_shared_with_replaced_a_key() {
    let mut rng = TestRng(152);
    let carol = CarolWithTwoDevices::create(&mut rng);
    let mut org = carol.organization(&mut rng);
    org.add_direct_folder(&mut rng, FOLDER, &[&carol.carol]);
    org.renew_founders_key(&mut rng);

    let _ = org.rotate_all(&mut rng);
    // The two rotations read the folders of their groups, which are none.
    assert_eq!(org.http.folder_reads(), 0);
    assert_eq!(org.http.renewed_folders, [""; 0]);
}

/// A folder and the one above it are both shared with Carol. The new key of the upper
/// one changes what the lower one builds on, whichever the server shows first.
#[test]
fn a_folder_below_another_one_gets_its_key_after_it() {
    for lower_is_shown_first in [false, true] {
        let mut rng = TestRng(153);
        let mut carol = CarolWithTwoDevices::create(&mut rng);
        let mut org = carol.organization(&mut rng);
        org.add_direct_folder(&mut rng, FOLDER, &[&carol.carol]);
        let alice = actor(&org.alice);
        org.add_direct_folder_below(&alice, FOLDER, OTHER_FOLDER, &[&carol.carol]);
        if lower_is_shown_first {
            org.http.folders.reverse();
        }
        let devices = carol.remove_phone(&mut rng);
        org.http.show_devices(CAROL, &devices);

        let _ = org.rotate_all(&mut rng);
        assert_eq!(org.http.renewed_folders, [FOLDER, OTHER_FOLDER]);
        assert_eq!(org.http.folder_epoch(OTHER_FOLDER, CAROL), 2);
    }
}

/// Nobody can hand an administrator a key in Carol's name with a device that she
/// removed. The same new key is taken if a device of hers signs it.
#[test]
fn a_key_that_a_removed_device_signs_is_wrapped_for_nothing() {
    for phone_signs in [true, false] {
        let mut rng = TestRng(154);
        let (mut carol, mut org) = after_a_removal(&mut rng, &[FOLDER]);
        let mut devices = carol.next_key_of_the_laptop(&mut rng);
        if phone_signs {
            devices = carol.signed_by_the_phone(&devices);
        }
        org.http.show_devices(CAROL, &devices);

        if !phone_signs {
            assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
            assert_eq!(org.http.folder_epoch(FOLDER, CAROL), 3);
            continue;
        }
        let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
        assert_eq!(rotated, [""; 0]);
        assert_eq!(kept_groups(&refusals), [MEMBER_GRP]);
        assert_eq!(refusals[0].user_id.as_deref(), Some(CAROL));
        assert_eq!(org.http.renewed_folders, [""; 0]);
        assert_eq!(org.http.folder_epoch(FOLDER, CAROL), 1);
        let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
        assert!(!incidents.is_empty(), "{}", refusals[0].error);
    }
}

/// The server hides the removal and shows a new key that the phone signed on top of the
/// state before it. An install that has seen the removal refuses that.
///
/// One that has not cannot tell, which `docs/security-guarantees/boundaries.md` lists as
/// a limit of what a client detects. That case shows here that nothing else is wrong
/// with the phone's list.
#[test]
fn a_list_without_the_removal_is_refused_by_whoever_has_seen_it() {
    // One new key makes the list as long as the real one, and two make it longer.
    for (has_seen_the_removal, new_keys) in [(true, 1), (true, 2), (false, 1)] {
        let mut rng = TestRng(155);
        let (mut carol, mut org) = after_a_removal(&mut rng, &[FOLDER]);
        if has_seen_the_removal {
            // The folder keeps its old key, so there is something to give away.
            org.http.fail(REKEY, Failure::Status(403), 1);
            let (_, refusals) = org.rotate_what_is_possible(&mut rng);
            assert_eq!(kept_folders(&refusals), [FOLDER]);
        }
        let branch = carol.branch_of_the_phone(&mut rng, new_keys);
        org.http.show_devices(CAROL, &branch);
        org.now_ms += 60 * 60 * 1000;

        let (_, refusals) = org.rotate_what_is_possible(&mut rng);
        let renewed = &org.http.renewed_folders;
        if has_seen_the_removal {
            assert_eq!(refusals[0].user_id.as_deref(), Some(CAROL));
            assert_eq!(*renewed, [""; 0], "{new_keys}");
            assert_eq!(org.http.folder_epoch(FOLDER, CAROL), 1);
        } else {
            assert!(refusals.is_empty(), "{refusals:?}");
            assert_eq!(*renewed, [FOLDER]);
        }
    }
}

/// The device list that the server shows for Dave is not signed by Dave's root key, so a
/// folder that Dave may read too keeps its key. The other one gets a new key.
#[test]
fn a_reader_with_a_forged_list_keeps_only_their_own_folder_back() {
    let mut rng = TestRng(156);
    let mut carol = CarolWithTwoDevices::create(&mut rng);
    let dave = RosterUser::create(&mut rng, DAVE);
    let known = Some(IdentityPinProvenance::Link);
    let members = [(&carol.carol, known), (&dave, known)];
    let mut org = SharedOrg::create(&mut rng, &members.map(|(user, pin)| Member { user, pin }));
    org.add_direct_folder(&mut rng, FOLDER, &[&carol.carol, &dave]);
    org.add_direct_folder(&mut rng, OTHER_FOLDER, &[&carol.carol]);
    let devices = carol.remove_phone(&mut rng);
    org.http.show_devices(CAROL, &devices);
    let stranger = RosterUser::create(&mut rng, DAVE);
    org.http.show_user(&stranger);

    let (_, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(kept_folders(&refusals), [FOLDER]);
    let of_folder = |it: &&KeyRefusal| it.holder == KeyHolder::Folder(FOLDER.to_owned());
    let refusal = refusals.iter().find(of_folder).unwrap();
    assert_eq!(refusal.user_id.as_deref(), Some(DAVE));
    assert_eq!(org.http.renewed_folders, [OTHER_FOLDER]);
}

/// A folder that this user may not change stops neither the others nor the look.
#[test]
fn a_folder_that_cannot_get_a_new_key_does_not_stop_the_others() {
    // Another change came first: once is tried again, and always is given up.
    for (status, times, is_renewed) in [
        (403, usize::MAX, false),
        (409, 1, true),
        (409, usize::MAX, false),
    ] {
        let mut rng = TestRng(157);
        let (_, mut org) = after_a_removal(&mut rng, &[FOLDER, OTHER_FOLDER]);
        org.http.fail(REKEY, Failure::Status(status), times);

        let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
        assert_eq!(rotated, [MEMBER_GRP]);
        let kept = if is_renewed { &[][..] } else { &[FOLDER] };
        assert_eq!(kept_folders(&refusals), kept, "{status} {times}");
        assert_eq!(org.http.folder_epoch(OTHER_FOLDER, CAROL), 2);
        let epoch = org.http.folder_epoch(FOLDER, CAROL);
        assert_eq!(epoch, if is_renewed { 2 } else { 1 }, "{status} {times}");
    }
}

/// The server may be down for a moment. That is no answer about the folder, and the
/// folder that has its key by then is still reported.
#[test]
fn a_failure_that_says_nothing_about_a_folder_is_an_error() {
    let mut rng = TestRng(158);
    let (_, mut org) = after_a_removal(&mut rng, &[FOLDER, OTHER_FOLDER]);
    let other = REKEY.replace(FOLDER, OTHER_FOLDER);
    org.http.fail(&other, Failure::Status(503), 2);

    let mut renewed = Vec::new();
    let mut failed = 0;
    loop {
        match org.rotate(&mut rng) {
            Ok(outcome) => {
                renewed.extend(outcome.renewed_folder_ids);
                if matches!(outcome.state, KeyLookState::Finished) {
                    break;
                }
            }
            Err(_) => failed += 1,
        }
        assert!(failed < 3);
    }
    assert_eq!(failed, 1);
    assert_eq!(renewed, [FOLDER, OTHER_FOLDER]);
}

/// The list of folders is not signed. It can name a folder that is gone, that belongs to
/// someone else, or that the server swaps for another one.
#[test]
fn what_the_server_lists_gives_nobody_a_key() {
    let mut rng = TestRng(159);
    let (carol, mut org) = after_a_removal(&mut rng, &[]);
    let gone = "77777777-7777-4777-8777-777777777779";
    org.list_folder(gone, 0, &[CAROL]);
    assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
    assert_eq!(org.http.renewed_folders, [""; 0]);

    // Carol is listed for a folder that is not shared with her.
    org.add_direct_folder(&mut rng, FOLDER, &[]);
    org.list_folder(FOLDER, 0, &[CAROL]);
    assert_eq!(org.rotate_all(&mut rng), [""; 0]);
    assert_eq!(org.http.renewed_folders, [""; 0]);

    // The answer for that folder is another one, whose signed state has its own id.
    org.add_direct_folder(&mut rng, OTHER_FOLDER, &[&carol.carol]);
    org.http.folders.swap(0, 1);
    org.http.folders[0]["containerId"] = json!(FOLDER);
    let _ = org.http.folders.pop();
    let (_, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(kept_folders(&refusals), [FOLDER]);
    assert_eq!(org.http.renewed_folders, [""; 0]);
}

/// Bob may change a folder of Alice's in another organization. The server lists it as one
/// that this organization shares with Carol. That is recorded whoever can read the folder:
/// Carol with her old key, nobody whose key is old, or also somebody who is no member here.
#[test]
fn a_folder_of_another_organization_keeps_its_key() {
    for (carol_reads, dave_reads) in [(true, false), (false, false), (true, true)] {
        let mut rng = TestRng(160);
        let (carol, mut org) = after_a_removal(&mut rng, &[OTHER_FOLDER]);
        let dave = RosterUser::create(&mut rng, DAVE);
        let mut readers = vec![(&carol.carol, carol_reads), (&dave, dave_reads)];
        readers.retain(|(_, reads)| *reads);
        let readers: Vec<_> = readers.into_iter().map(|(user, _)| user).collect();
        let mut alice = actor(&org.alice);
        alice.author.organization_id = "99999999-9999-4999-8999-999999999991".to_owned();
        org.add_direct_folder_of(&mut rng, &alice, FOLDER, &readers);
        if !carol_reads {
            org.list_folder(FOLDER, 0, &[CAROL]);
        }

        let (_, refusals) = org.rotate_what_is_possible(&mut rng);
        let case = format!("carol: {carol_reads}, dave: {dave_reads}");
        assert_eq!(kept_folders(&refusals), [FOLDER], "{case}");
        assert_eq!(org.http.renewed_folders, [OTHER_FOLDER], "{case}");
        let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
        let named: Vec<_> = incidents
            .iter()
            .map(|it| (it.object_id.as_deref(), it.code.as_str()))
            .collect();
        assert_eq!(named, [(Some(FOLDER), "object_mismatch")], "{case}");
    }
}

/// Bob's folder is shared with Carol, and Dave can read it too or has a folder in it. Both
/// folders get their new keys together. Bob's install knows Dave only by what the server
/// showed first, so somebody whom it has verified has to vouch for him.
#[test]
fn a_new_key_is_wrapped_only_for_people_somebody_vouches_for() {
    for (dave_is_below, alice_is_verified) in
        [(true, false), (false, false), (true, true), (false, true)]
    {
        let mut rng = TestRng(161);
        let mut carol = CarolWithTwoDevices::create(&mut rng);
        let dave = RosterUser::create(&mut rng, DAVE);
        let by_link = Some(IdentityPinProvenance::Link);
        let by_sight = Some(IdentityPinProvenance::Observed);
        let members = [(&carol.carol, by_link), (&dave, by_sight)];
        let mut org = SharedOrg::create(&mut rng, &members.map(|(user, pin)| Member { user, pin }));
        let devices = carol.remove_phone(&mut rng);
        org.http.show_devices(CAROL, &devices);
        // No group is outdated afterwards, so nothing else looks at who Dave is.
        assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
        if !alice_is_verified {
            org.forget_that_alice_is_verified();
        }

        let bob = actor(&org.bob);
        if dave_is_below {
            org.add_direct_folder_of(&mut rng, &bob, FOLDER, &[&carol.carol]);
            org.add_direct_folder_below(&bob, FOLDER, OTHER_FOLDER, &[&dave]);
        } else {
            org.add_direct_folder_of(&mut rng, &bob, FOLDER, &[&carol.carol, &dave]);
        }
        let (_, refusals) = org.rotate_what_is_possible(&mut rng);
        if alice_is_verified {
            assert!(refusals.is_empty(), "{refusals:?}");
            let renewed = [FOLDER, OTHER_FOLDER];
            let count = 1 + usize::from(dave_is_below);
            assert_eq!(org.http.renewed_folders, renewed[..count]);
            continue;
        }
        assert_eq!(org.http.renewed_folders, [""; 0]);
        assert_eq!(kept_folders(&refusals), [FOLDER]);
        assert_eq!(refusals[0].user_id.as_deref(), Some(DAVE));
        let why = refusals[0].error.to_string();
        assert!(why.contains("vouches for"), "{why}");
    }
}

/// Carol replaces her key once more after Bob's install has read it. The API refuses the
/// folder's new key then, and the next attempt has to be for her newest one.
#[test]
fn a_refused_change_has_the_keys_read_again() {
    let mut rng = TestRng(162);
    let (mut carol, mut org) = after_a_removal(&mut rng, &[FOLDER]);
    assert_eq!(
        org.rotate(&mut rng).unwrap().rotated_group_ids,
        [MEMBER_GRP]
    );
    // This run reads her key and has everything but the folder's answer.
    org.http.fail(REKEY, Failure::Status(409), 1);
    let _ = org.rotate(&mut rng).unwrap();
    assert_eq!(org.http.renewed_folders, [""; 0]);

    let devices = carol.next_key_of_the_laptop(&mut rng);
    org.http.show_devices(CAROL, &devices);
    let _ = org.rotate_all(&mut rng);
    assert_eq!(org.http.folder_epoch(FOLDER, CAROL), 3);
}

/// The folders below one with a new key are to cite it. If that fails, the caller still
/// hears of the new key, and the next run tries it again.
#[test]
fn a_citation_that_failed_is_tried_again() {
    let mut rng = TestRng(163);
    let (_, mut org) = after_a_removal(&mut rng, &[FOLDER]);
    org.hold_folder_below(FOLDER, OTHER_FOLDER);
    assert_eq!(
        org.rotate(&mut rng).unwrap().rotated_group_ids,
        [MEMBER_GRP]
    );

    let recite = format!("/containers/{OTHER_FOLDER}/recite");
    org.http.fail(&recite, Failure::Status(503), 2);
    let renewing = org.rotate(&mut rng).unwrap();
    assert_eq!(renewing.renewed_folder_ids, [FOLDER]);
    assert!(matches!(renewing.state, KeyLookState::Unfinished));
    let _ = org.rotate(&mut rng).unwrap_err();
    // The API has nothing against the next one, but this server does not know the folder.
    assert_eq!(org.rotate_all(&mut rng), [""; 0]);

    let is_citation = |request: &&String| **request == recite;
    assert_eq!(org.http.requests.iter().filter(is_citation).count(), 3);
    assert_eq!(org.http.renewed_folders, [FOLDER]);
}

/// Carol adds a tablet after Bob's install has read her devices. She makes a folder on it,
/// or one in a folder that she had, and both get their new keys together.
#[test]
fn a_folder_that_a_new_device_signed_has_the_devices_read_again() {
    for is_below in [false, true] {
        let mut rng = TestRng(164);
        let (mut carol, mut org) = after_a_removal(&mut rng, &[]);
        assert_eq!(
            org.rotate(&mut rng).unwrap().rotated_group_ids,
            [MEMBER_GRP]
        );
        let ([before, after], tablet) = carol.add_a_tablet(&mut rng);
        org.http.replace_devices(CAROL, &before, &after);
        if is_below {
            org.add_direct_folder_of(&mut rng, &actor(&carol.carol), FOLDER, &[]);
            org.add_direct_folder_below(&tablet, FOLDER, OTHER_FOLDER, &[]);
        } else {
            org.add_direct_folder_of(&mut rng, &tablet, FOLDER, &[]);
        }
        org.list_folder(FOLDER, 0, &[CAROL]);

        let _ = org.rotate_all(&mut rng);
        let renewed = [FOLDER, OTHER_FOLDER];
        assert_eq!(org.http.renewed_folders, renewed[..=usize::from(is_below)]);
        assert_eq!(org.http.folder_epoch(FOLDER, CAROL), 2);
    }
}
