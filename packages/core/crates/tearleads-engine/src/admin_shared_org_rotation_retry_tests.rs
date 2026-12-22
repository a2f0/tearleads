//! What a look reads again after a folder did not get its new key.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use crate::admin_roster_vouching_fixtures::{NOW_ISO, RosterUser, authed_chain_client};
use crate::admin_shared_org_rotation_carol_fixtures::{CarolWithTwoDevices, after_a_removal};
use crate::admin_shared_org_rotation_direct_fixtures::{FOLDER, OTHER_FOLDER};
use crate::admin_shared_org_rotation_fixtures::{ALICE, CAROL, Failure, SharedOrg};
use crate::admin_shared_org_rotation_folder_fixtures::actor;
use crate::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
use crate::sync::mutations::rebase_container_writer_projection;
use crate::test_support::{FixedClock, TestRng};

const LOWEST_FOLDER: &str = "77777777-7777-4777-8777-777777777773";
const HELD_FOLDER: &str = "77777777-7777-4777-8777-777777777774";

/// Alice has a new key, so her folder gets one, and with it the folder below, which Carol
/// reads.
fn add_folders_of_alice(
    rng: &mut TestRng,
    org: &mut SharedOrg,
    ids: [&str; 2],
    carol: &RosterUser,
) {
    let alice = actor(&org.alice);
    org.add_direct_folder(rng, ids[0], &[]);
    org.add_direct_folder_below(&alice, ids[0], ids[1], &[carol]);
    org.list_folder(ids[0], 0, &[ALICE]);
}

/// The look knows Carol's devices as they were before she removed her phone. The server
/// refuses the new keys, and does not say because of whom.
#[test]
fn a_new_key_of_a_reader_below_is_read_again() {
    let mut rng = TestRng(181);
    let mut carol = CarolWithTwoDevices::create(&mut rng);
    let mut org = carol.organization(&mut rng);
    add_folders_of_alice(&mut rng, &mut org, [FOLDER, OTHER_FOLDER], &carol.carol);
    org.renew_founders_key(&mut rng);
    let rekey = format!("/containers/{FOLDER}/rekey");
    // The next look can follow at once and keeps what this one has read.
    org.http.fail(&rekey, Failure::Status(403), 1);
    let (_, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(refusals.len(), 1, "{refusals:?}");

    let devices = carol.remove_phone(&mut rng);
    org.http.show_devices(CAROL, &devices);
    org.http.fail(&rekey, Failure::Status(409), 1);
    let _ = org.rotate_all(&mut rng);
    assert_eq!(org.http.renewed_folders, [FOLDER, OTHER_FOLDER]);
    assert_eq!(org.http.folder_epoch(OTHER_FOLDER, CAROL), 2);
}

/// The look has let Carol in for one folder. Before it goes on with the next, Bob's install
/// sees her new tablet.
#[test]
fn a_new_device_of_a_reader_below_is_read_again() {
    let mut rng = TestRng(183);
    let mut carol = CarolWithTwoDevices::create(&mut rng);
    let mut org = carol.organization(&mut rng);
    org.add_direct_folder(&mut rng, FOLDER, &[&carol.carol]);
    org.list_folder(FOLDER, 0, &[ALICE]);
    org.hold_folder_below(FOLDER, HELD_FOLDER);
    org.renew_founders_key(&mut rng);
    // The look is not over after the first folder.
    let recite = format!("/containers/{HELD_FOLDER}/recite");
    org.http.fail(&recite, Failure::Status(503), 1);
    while org.http.renewed_folders.is_empty() {
        let _ = org.rotate(&mut rng).unwrap();
    }

    add_folders_of_alice(
        &mut rng,
        &mut org,
        [OTHER_FOLDER, LOWEST_FOLDER],
        &carol.carol,
    );
    let ([_, mut devices], _) = carol.add_a_tablet(&mut TestRng(7));
    org.http.show_devices(CAROL, &devices);
    let clock = FixedClock(org.now_ms);
    let mut client = authed_chain_client(&mut devices, &clock, CAROL);
    let of_carol = SyncUserDeviceChainParams {
        user_id: CAROL,
        root_signing_public_key: &carol.carol.root.signing_public_key,
        root_recovery_public_key: &carol.carol.root.recovery_public_key,
        starting_chain: None,
        now_iso: NOW_ISO,
    };
    let _ = sync_user_device_chain(&mut org.bob_device.db, &mut client, of_carol).unwrap();
    let _ = org.rotate_all(&mut rng);
    let renewed = [FOLDER, OTHER_FOLDER, LOWEST_FOLDER];
    assert_eq!(org.http.renewed_folders, renewed);
}

/// The folder in the middle does not know yet that the one above it has a new key, so it
/// gets one before Carol's folder below it. Then the server is down. The caller has to
/// hear of the new key all the same.
#[test]
fn a_new_key_above_is_not_lost_if_the_folder_fails() {
    let mut rng = TestRng(182);
    let (carol, mut org) = after_a_removal(&mut rng, &[FOLDER]);
    let alice = actor(&org.alice);
    org.add_direct_folder_below(&alice, FOLDER, OTHER_FOLDER, &[]);
    org.add_direct_folder_below(&alice, OTHER_FOLDER, LOWEST_FOLDER, &[&carol.carol]);
    let below = org.http.folders.split_off(1);
    let _ = org.rotate_all(&mut rng);
    assert_eq!(org.http.renewed_folders, [FOLDER]);
    for folder in below {
        let moved = rebase_container_writer_projection(&folder, &org.http.folders[0]);
        org.http.folders.push(moved.unwrap());
    }

    let rekey = format!("/containers/{LOWEST_FOLDER}/rekey");
    org.http.fail(&rekey, Failure::Status(503), 1);
    let outcome = org.rotate(&mut rng).unwrap();
    assert_eq!(org.http.renewed_folders[1], OTHER_FOLDER);
    let renewed = outcome.renewed_folder_ids;
    assert!(renewed.iter().any(|id| id == OTHER_FOLDER), "{renewed:?}");
    assert!(outcome.effects.evicted_container_ids.contains(OTHER_FOLDER));
}
