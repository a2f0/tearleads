//! A folder that a rotation cannot accept, when a group could not be read.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::json;
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::schema::ensure_all_client_tables;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::shared_org_rotation::ROTATION_OPERATION;
use crate::admin::shared_org_rotation_refusals::explain_refused_folder;
use crate::admin_roster_vouching_fixtures::ORG_ID;
use crate::admin_shared_org_rotation_fixtures::{ADMIN_GRP, ALICE, MEMBER_GRP, SharedOrg};
use crate::admin_shared_org_rotation_folder_fixtures::{
    EDITORS_GRP, EditorsMayWrite, FOLDER, OTHER_FOLDER, OrgWithFolders,
};
use crate::sync::SyncError;
use crate::test_support::TestRng;

const ANOTHER_ORG: &str = "99999999-9999-4999-8999-999999999999";
const BOTH_PLACES: [EditorsMayWrite; 2] =
    [EditorsMayWrite::InItsParent, EditorsMayWrite::InTheFolder];

/// Runs two looks. Both leave `Members` with its key and name it, whether or not
/// the folder that was refused is an incident.
fn look_twice_without_editors(org: &mut SharedOrg, rng: &mut TestRng) {
    for (look, expected) in [&[ADMIN_GRP][..], &[]].into_iter().enumerate() {
        let (rotated, refusals) = org.rotate_what_is_possible(rng);
        assert_eq!(rotated, expected, "look {look}");
        let mut named: Vec<_> = refusals
            .iter()
            .map(|refusal| refusal.group_id.as_str())
            .collect();
        named.sort_unstable();
        assert_eq!(named, [MEMBER_GRP, EDITORS_GRP], "look {look}");
        assert_eq!(org.http.rotated, [ADMIN_GRP]);
        assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, ALICE), 1);
        assert_eq!(org.http.folder_reads(), look + 1);
    }
}

/// What is wrong here is only that `Editors` cannot be read: with it, the same
/// folder is accepted.
#[test]
fn a_folder_whose_editors_can_be_read_is_accepted() {
    for editors in BOTH_PLACES {
        let mut rng = TestRng(131);
        let mut folders = OrgWithFolders::create(&mut rng);
        folders.add_folder_that_carol_changed(&mut rng, FOLDER, editors);
        let mut org = folders.org;
        org.renew_founders_key(&mut rng);

        // The server in memory answers no changes of folders, so the run that
        // commits `Members` ends with an error.
        let last = (0..10).find_map(|_| org.rotate(&mut rng).err());
        assert_eq!(
            org.http.rotated,
            [ADMIN_GRP, EDITORS_GRP, MEMBER_GRP],
            "{editors:?}: {last:?}"
        );
        let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
        assert!(incidents.is_empty(), "{editors:?}: {incidents:?}");
    }
}

/// The incidents of two looks that cannot read `Editors`. `add_folders` puts the
/// folders on the server.
fn incidents_without_editors(
    seed: u8,
    known_owner: Option<&str>,
    add_folders: impl FnOnce(&mut OrgWithFolders, &mut TestRng),
) -> Vec<SecurityIncidentRecord> {
    let mut rng = TestRng(seed);
    let mut folders = OrgWithFolders::create(&mut rng);
    add_folders(&mut folders, &mut rng);
    folders.hide_editors();
    let mut org = folders.org;
    org.renew_founders_key(&mut rng);
    let db = &mut org.bob_device.db;
    if let Some(owner) = known_owner {
        let _ = pin_principal_policy_owner(db, "group", EDITORS_GRP, owner).unwrap();
    }
    look_twice_without_editors(&mut org, &mut rng);
    list_security_incidents(&mut org.bob_device.db, 20).unwrap()
}

fn assert_one_incident(incidents: &[SecurityIncidentRecord], code: &str) {
    let [incident] = incidents else {
        panic!("not one incident: {incidents:?}");
    };
    assert_eq!(incident.code, code);
    assert_eq!(incident.operation, ROTATION_OPERATION);
    assert_eq!(incident.object_id.as_deref(), Some(MEMBER_GRP));
}

/// Carol changed the folder last, and only `Editors` lets her.
#[test]
fn a_folder_that_names_an_unread_group_is_no_incident() {
    for editors in BOTH_PLACES {
        let incidents = incidents_without_editors(132, None, |folders, rng| {
            folders.add_folder_that_carol_changed(rng, FOLDER, editors);
        });
        assert!(incidents.is_empty(), "{editors:?}: {incidents:?}");
    }
}

/// This install knows that `Editors` belongs to another organization, so the
/// directory and the folder contradict what it verified before — both when
/// Carol signed the folder (access check) and when Alice signed it
/// (`check_stored_group_owners`). The other groups go on.
#[test]
fn a_group_of_another_organization_excuses_no_folder() {
    for carol_changed in [false, true] {
        for editors in BOTH_PLACES {
            let incidents = incidents_without_editors(135, Some(ANOTHER_ORG), |folders, rng| {
                if carol_changed {
                    folders.add_folder_that_carol_changed(rng, FOLDER, editors);
                } else {
                    folders.add_folder(rng, FOLDER, editors);
                }
            });
            let mut named: Vec<_> = incidents
                .iter()
                .map(|incident| (incident.object_id.as_deref(), incident.code.as_str()))
                .collect();
            named.sort_unstable();
            let expected = [MEMBER_GRP, EDITORS_GRP].map(|id| (Some(id), "unauthorized"));
            assert_eq!(named, expected, "carol_changed={carol_changed} {editors:?}");
        }
    }
}

/// The folder names the group that could not be read, as in the first test. That
/// group explains no broken signature.
#[test]
fn a_broken_signature_stays_an_incident_if_the_folder_names_an_unread_group() {
    for editors in BOTH_PLACES {
        let incidents = incidents_without_editors(134, None, |folders, rng| {
            folders.add_folder_with_a_broken_signature(rng, FOLDER, editors);
        });
        assert_one_incident(&incidents, "signature_mismatch");
    }
}

#[test]
fn only_a_readable_grant_to_an_unread_group_excuses_a_folder() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1).unwrap();
    let unread = BTreeSet::from([EDITORS_GRP.to_owned()]);
    let path = |kind: &str, id: &str| {
        let grants = json!([{ "subjectType": kind, "subjectId": id, "accessLevel": "write" }]);
        json!({ "path": [{ "state": { "directGrants": grants } }] })
    };
    for (folder, is_excused) in [
        (path("group", EDITORS_GRP), true),
        (path("group", MEMBER_GRP), false),
        (path("user", EDITORS_GRP), false),
        (json!({}), false),
        (json!({ "path": EDITORS_GRP }), false),
        (
            json!({ "path": [{ "state": { "directGrants": EDITORS_GRP } }] }),
            false,
        ),
    ] {
        for code in [
            KeyingVerificationCode::Unauthorized,
            KeyingVerificationCode::HashMismatch,
        ] {
            let err = SyncError::Keying(KeyingRefusal::verification(code, "refused"));
            let err = explain_refused_folder(&mut db, err, &folder, ORG_ID, &unread);
            let stays = !is_excused || code != KeyingVerificationCode::Unauthorized;
            assert_eq!(
                matches!(err, SyncError::Keying(_)),
                stays,
                "{folder}: {err}"
            );
        }
    }
}

/// Carol was never allowed to change the folder. A server must not hide that by
/// keeping back a group that has nothing to do with it, not even if another
/// folder in the same answer names that group.
#[test]
fn a_forged_change_stays_an_incident_if_an_unrelated_group_is_unread() {
    for another_folder_names_it in [false, true] {
        let incidents = incidents_without_editors(133, None, |folders, rng| {
            if another_folder_names_it {
                folders.add_folder(rng, OTHER_FOLDER, EditorsMayWrite::InItsParent);
            }
            folders.add_folder_with_a_forged_change(rng, FOLDER);
        });
        assert_one_incident(&incidents, "unauthorized");
    }
}
