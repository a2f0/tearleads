//! A folder that a rotation cannot accept, when a group could not be read.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::schema::ensure_all_client_tables;
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use super::admin_roster_vouching_fixtures::ORG_ID;
use super::admin_shared_org_rotation_fixtures::{ADMIN_GRP, ALICE, MEMBER_GRP, SharedOrg};
use super::admin_shared_org_rotation_folder_fixtures::{
    EDITORS_GRP, EditorsMayWrite, FOLDER, OTHER_FOLDER, OrgWithFolders,
};
use crate::admin::shared_org_rotation::ROTATION_OPERATION;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::{ServedProjectionRef, SyncError, explain_refused_folder};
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
            .filter_map(|refusal| refusal.group_id())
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
            [ADMIN_GRP, MEMBER_GRP],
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

/// Carol changed the folder last, as above. It gets a new key together with the folder
/// above it, which is shared with Alice by name.
#[test]
fn a_folder_below_that_names_an_unread_group_is_no_incident() {
    let mut rng = TestRng(136);
    let mut folders = OrgWithFolders::create(&mut rng);
    folders.add_folder_that_carol_changed(&mut rng, FOLDER, EditorsMayWrite::InTheFolder);
    let parent = folders.share_the_parent_with_alice();
    folders.hide_editors();
    let mut org = folders.org;
    org.renew_founders_key(&mut rng);

    let (_, refusals) = org.rotate_what_is_possible(&mut rng);
    let mut kept = refusals.iter().filter(|it| it.folder_id() == Some(parent));
    let why = kept.next().unwrap().error.to_string();
    assert!(why.contains(EDITORS_GRP), "{why}");
    assert_eq!(org.http.renewed_folders, [""; 0]);
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert!(incidents.is_empty(), "{incidents:?}");
}

/// Carol was never allowed to change the folder, and `Editors` has nothing to do with it.
/// It would get a new key together with the folder above it.
#[test]
fn a_forged_folder_below_stays_an_incident_if_an_unrelated_group_is_unread() {
    let mut rng = TestRng(138);
    let mut folders = OrgWithFolders::create(&mut rng);
    folders.add_folder_with_a_forged_change(&mut rng, FOLDER);
    let parent = folders.share_the_parent_with_alice();
    folders.hide_editors();
    let mut org = folders.org;
    org.renew_founders_key(&mut rng);

    let (_, refusals) = org.rotate_what_is_possible(&mut rng);
    assert!(refusals.iter().any(|it| it.folder_id() == Some(parent)));
    assert_eq!(org.http.renewed_folders, [""; 0]);
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    let mut named: Vec<_> = incidents
        .iter()
        .map(|it| (it.object_id.as_deref(), it.code.as_str()))
        .collect();
    named.sort_unstable();
    let expected = [MEMBER_GRP, parent].map(|id| (Some(id), "unauthorized"));
    assert_eq!(named, expected);
}

/// Carol changed the folder last, on a tablet that is newer than what Bob's install has
/// read of her devices. She cannot read the folder above it, which needs a new key.
#[test]
fn a_folder_below_that_a_new_device_signed_gets_its_key() {
    let mut rng = TestRng(137);
    let mut folders = OrgWithFolders::create(&mut rng);
    folders.carol_adds_a_tablet(&mut rng);
    folders.add_folder_that_carol_changed(&mut rng, FOLDER, EditorsMayWrite::InTheFolder);
    let parent = folders.share_the_parent_with_alice();
    let mut org = folders.org;
    org.renew_founders_key(&mut rng);

    let (_, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(org.http.renewed_folders, [parent, FOLDER], "{refusals:?}");
    assert_eq!(org.http.folder_epoch(parent, ALICE), 2);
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
    let unread = StringSet::from([EDITORS_GRP.to_owned()]);
    let path = |kind: &str, id: &str, level: &str| {
        let grants = json!([{ "subjectType": kind, "subjectId": id, "accessLevel": level }]);
        json!({ "path": [{ "state": { "directGrants": grants } }] })
    };
    for (folder, is_excused) in [
        (path("group", EDITORS_GRP, "write"), true),
        (path("group", EDITORS_GRP, "admin"), true),
        (path("group", EDITORS_GRP, "read"), false),
        (
            json!({ "path": [{ "state": { "directGrants": [{ "subjectType": "group", "subjectId": EDITORS_GRP }] } }] }),
            false,
        ),
        (path("group", MEMBER_GRP, "write"), false),
        (path("user", EDITORS_GRP, "write"), false),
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
            let err = explain_refused_folder(
                &mut db,
                err,
                ServedProjectionRef::from_wire(&folder),
                ORG_ID,
                &StringMap::new(),
                &unread,
            );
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

/// Naming a foreign-organization group anywhere on the folder projection —
/// whether in `directGrants` (not unread) or in `containerKeks` — must keep
/// the `unauthorized` incident even when an unread write group of this
/// organization is also present on the path.
#[test]
fn a_foreign_group_on_a_folder_with_an_unread_group_stays_an_incident() {
    const FOREIGN_GRP: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1).unwrap();
    let _ = pin_principal_policy_owner(&mut db, "group", FOREIGN_GRP, ANOTHER_ORG).unwrap();
    let unread = StringSet::from([EDITORS_GRP.to_owned()]);

    let direct_foreign = json!({
        "path": [{
            "state": {
                "organizationId": ORG_ID,
                "directGrants": [
                    { "subjectType": "group", "subjectId": EDITORS_GRP, "accessLevel": "write" },
                    { "subjectType": "group", "subjectId": FOREIGN_GRP, "accessLevel": "read" }
                ]
            }
        }]
    });
    let foreign_ref = |org_id: &str| {
        json!({
            "path": [{
                "state": {
                    "organizationId": ORG_ID,
                    "directGrants": [
                        { "subjectType": "group", "subjectId": EDITORS_GRP, "accessLevel": "write" }
                    ]
                }
            }],
            "containerKeks": [{
                "containerManifestHistory": [{
                    "state": {
                        "organizationId": org_id,
                        "referencedPrincipalHeads": [{
                            "principalType": "group",
                            "principalId": FOREIGN_GRP,
                            "version": 1,
                            "keyEpoch": 1,
                            "keyFingerprint": "fp",
                            "stateHash": "sh"
                        }]
                    }
                }]
            }]
        })
    };

    for (label, folder) in [
        ("directGrants foreign group", direct_foreign),
        ("containerKeks foreign group in ORG_ID", foreign_ref(ORG_ID)),
        (
            "containerKeks foreign group in ANOTHER_ORG",
            foreign_ref(ANOTHER_ORG),
        ),
    ] {
        let err = SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Unauthorized,
            "refused",
        ));
        let explained = explain_refused_folder(
            &mut db,
            err,
            ServedProjectionRef::from_wire(&folder),
            ORG_ID,
            &StringMap::new(),
            &unread,
        );
        assert!(
            matches!(explained, SyncError::Keying(_)),
            "{label}: expected Keying incident, got {explained}"
        );
    }
}

/// A group present in `group_policies` whose stored owner is unknown fails
/// `check_stored_group_owners` and must not be excused by an unread write group.
#[test]
fn an_unpinned_policy_group_on_a_folder_with_an_unread_group_stays_an_incident() {
    const UNPINNED_GRP: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1).unwrap();
    let unread = StringSet::from([EDITORS_GRP.to_owned()]);
    let mut policies = StringMap::new();
    let _ = policies.insert(
        UNPINNED_GRP.to_owned(),
        GroupPrincipalPolicyRef {
            principal_id: UNPINNED_GRP.to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "sh".to_owned(),
            key_fingerprint: "fp".to_owned(),
            encapsulation_public_key_b64: String::new(),
            member_user_ids: Vec::new(),
            member_identities: tearleads_core::canonical::StringMap::new(),
            historical_heads: Vec::new(),
        },
    );
    let unpinned_folder = json!({
        "path": [{
            "state": {
                "organizationId": ORG_ID,
                "directGrants": [
                    { "subjectType": "group", "subjectId": EDITORS_GRP, "accessLevel": "write" }
                ],
                "referencedPrincipalHeads": [{
                    "principalType": "group",
                    "principalId": UNPINNED_GRP,
                    "version": 1,
                    "keyEpoch": 1,
                    "keyFingerprint": "fp",
                    "stateHash": "sh"
                }]
            }
        }]
    });
    let err = SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::Unauthorized,
        "refused",
    ));
    let explained = explain_refused_folder(
        &mut db,
        err,
        ServedProjectionRef::from_wire(&unpinned_folder),
        ORG_ID,
        &policies,
        &unread,
    );
    assert!(
        matches!(explained, SyncError::Keying(_)),
        "unpinned policy group: expected Keying incident, got {explained}"
    );
}
