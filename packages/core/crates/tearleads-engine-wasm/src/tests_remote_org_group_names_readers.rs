//! Who can open the container that a new group's name is sealed for. Someone who
//! has left keeps the keys from before, so the server needs only an old or a forged
//! state of it to let them read the name.

use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_core::keying::base64::decode_canonical_base64;

use super::names::{cached_group, folder_shared_with, metadata_folder};
use super::recipients::{PHONE_ID, pin_identity, served};
use super::*;
use crate::tests_child_projection_fixtures::Reader;

#[path = "tests_remote_org_group_office.rs"]
mod office;
use office::{ALICE, BOB, CAROL, Office};

const MEMBERS: (&str, &str) = (MEMBER_GRP, "read");
const CHOSEN_BY_OTHERS: &str = "not an admin chose the key";
const NOT_ALONE: &str = "not shared with Admins and Members alone";

/// The container key that the new group's name in `asked` is sealed with.
fn sealed_with(asked: &Value) -> Value {
    let (_, method, url, body) = first_http(asked);
    assert_eq!(method, "POST", "{url}");
    assert!(url.ends_with("/groups"), "{url}");
    let sealed = &body["initialGroupPolicy"]["encryptedPayload"]["ciphertext"];
    let sealed = decode_canonical_base64(sealed.as_str().unwrap()).unwrap();
    serde_json::from_slice::<Value>(&sealed).unwrap()["containerKeyEpochId"].clone()
}

fn key_of(folder: &Value) -> Value {
    folder["path"][0]["state"]["containerKeyEpochId"].clone()
}

#[test]
fn a_member_who_has_left_does_not_read_the_next_name() {
    let mut office = Office::new(MEMBER_GRP);
    let before = office.folder();
    office.remove(ALICE, BOB, MEMBER_GRP);
    let after = office.with_a_new_key(&before, ALICE);

    // The server answers with the state that Bob can open, and insists on it.
    let asked = office.create(&before);
    let (_, _, _, body) = first_http(&asked);
    assert_eq!(body["containerIds"], json!([names::FOLDER_ID]));
    let (error, incidents) = office
        .groups
        .refusal_after_reading(&asked, &served(&before));
    assert!(error.contains("before someone left"), "{error}");
    assert_eq!(incidents, 1);

    // The page's copy was old, and the server has the new state.
    let (id, ..) = first_http(&office.create(&before));
    let groups = &mut office.groups;
    let asked = deliver_json(&groups.host, &mut groups.state, id, 200, &served(&after));
    assert_eq!(sealed_with(&asked), key_of(&after));
    assert_eq!(office.incidents(), incidents);
}

#[test]
fn a_member_who_joined_changes_no_key() {
    let mut office = Office::new(MEMBER_GRP);
    let before = office.folder();
    office.remove(ALICE, CAROL, MEMBER_GRP);
    let before = office.with_a_new_key(&before, ALICE);
    office.add(CAROL, MEMBER_GRP);
    let after = office.with_the_same_key(&before, MEMBERS);
    for folder in [before, after] {
        let asked = office.create(&folder);
        assert_eq!(sealed_with(&asked), key_of(&folder));
        let (id, ..) = first_http(&asked);
        let refusal = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let groups = &mut office.groups;
        let _ = deliver_json(&groups.host, &mut groups.state, id, 403, &refusal);
    }
}

#[test]
fn a_name_is_sealed_only_for_admins_and_members() {
    let mut office = Office::new(MEMBER_GRP);
    let host = &office.groups.host;
    let [admins, members] = [ADMIN_GRP, MEMBER_GRP].map(|id| cached_group(host, id));
    let [alice, bob] = [ALICE, BOB].map(|person| &office.people[person].actor);
    let admins_read = Reader::Group(&admins, "admin");
    let shared = [
        vec![admins_read],
        vec![admins_read, Reader::Group(&members, "write")],
        vec![
            Reader::Group(&admins, "write"),
            Reader::Group(&members, "read"),
        ],
        vec![admins_read, Reader::Admin(&bob.target)],
        vec![
            admins_read,
            Reader::Group(&members, "read"),
            Reader::Admin(&bob.target),
        ],
    ];
    let folders = shared.map(|readers| {
        let folder = folder_shared_with(host, alice, &readers);
        create(&[&folder])["metadataProjection"].clone()
    });
    for folder in folders {
        let (error, _) = office.refusal(&folder);
        assert!(error.contains(NOT_ALONE), "{error}");
    }
}

/// Bob administered the container until `leave` took him out of both groups. He
/// still has its keys, and everything that a state of it has to cite is public.
fn forged_by_a_former_admin(leave: fn(&mut Office, Value) -> Value) -> (Office, Value) {
    let mut office = Office::new(ADMIN_GRP);
    let folder = office.folder();
    let known = leave(&mut office, folder);
    office.remove(ALICE, BOB, MEMBER_GRP);
    let forged = office.with_a_new_key(&known, BOB);
    (office, forged)
}

#[test]
fn a_former_admin_cannot_choose_the_key() {
    for (how, leave) in [
        (
            "removed",
            (|office, folder| {
                office.remove(ALICE, BOB, ADMIN_GRP);
                folder
            }) as fn(&mut Office, Value) -> Value,
        ),
        (
            "removed after he signed an earlier key",
            |office, folder| {
                office.remove(BOB, CAROL, ADMIN_GRP);
                let folder = office.with_a_new_key(&folder, BOB);
                office.remove(ALICE, BOB, ADMIN_GRP);
                folder
            },
        ),
        ("left by himself", |office, folder| {
            office.remove(BOB, BOB, ADMIN_GRP);
            folder
        }),
    ] {
        let (mut office, forged) = forged_by_a_former_admin(leave);
        let (error, incidents) = office.refusal(&forged);
        assert!(error.contains(CHOSEN_BY_OTHERS), "{how}: {error}");
        assert_eq!(incidents, 1, "{how}");

        // Giving Carol his key does not make it an admin's.
        let passed_on = office.with_the_same_key(&forged, MEMBERS);
        let (error, _) = office.refusal(&passed_on);
        assert!(error.contains(CHOSEN_BY_OTHERS), "{how}: {error}");

        // The next person to leave ends it.
        let incidents = office.incidents();
        office.remove(ALICE, CAROL, MEMBER_GRP);
        let replaced = office.with_a_new_key(&passed_on, ALICE);
        let asked = office.create(&replaced);
        assert_eq!(sealed_with(&asked), key_of(&replaced), "{how}");
        assert_eq!(office.incidents(), incidents, "{how}");
    }
}

/// The server sends the states, so it can leave out the one that gives Bob away.
#[test]
fn the_state_of_a_former_admin_cannot_be_left_out() {
    let (mut office, forged) = forged_by_a_former_admin(|office, folder| {
        office.remove(ALICE, BOB, ADMIN_GRP);
        folder
    });
    let mut passed_on = office.with_the_same_key(&forged, MEMBERS);
    let (error, _) = office.refusal(&passed_on);
    assert!(error.contains(CHOSEN_BY_OTHERS), "{error}");

    let hash = &forged["path"][0]["manifestHash"];
    let history = passed_on["containerKeks"][0]["containerManifestHistory"].as_array_mut();
    let history = history.unwrap();
    let states = history.len();
    history.retain(|bundle| bundle["manifestHash"] != *hash);
    assert_eq!(history.len() + 1, states);
    let (error, _) = office.refusal(&passed_on);
    assert!(error.contains("missing container manifest"), "{error}");
}

#[test]
fn a_former_admin_cannot_start_the_container_anew() {
    let mut office = Office::new(ADMIN_GRP);
    office.remove(ALICE, BOB, ADMIN_GRP);
    office.remove(ALICE, BOB, MEMBER_GRP);
    let bob = &office.people[BOB].actor;
    let himself = [Reader::Admin(&bob.target)];
    let forged = [(&himself[..], NOT_ALONE), (&[], CHOSEN_BY_OTHERS)].map(|(more, refused)| {
        let folder = metadata_folder(&office.groups.host, bob, more);
        (create(&[&folder])["metadataProjection"].clone(), refused)
    });
    for (forged, refused) in forged {
        let (error, _) = office.refusal(&forged);
        assert!(error.contains(refused), "{error}");
    }
    assert_eq!(office.incidents(), 1);
}

/// Verification looks a state up by its hash, and would find the second version.
#[test]
fn two_versions_of_one_state_are_refused() {
    let mut office = Office::new(MEMBER_GRP);
    let bob = Reader::Admin(&office.people[BOB].actor.target);
    let folder = metadata_folder(&office.groups.host, &office.people[ALICE].actor, &[bob]);
    let mut folder = create(&[&folder])["metadataProjection"].clone();
    let signed = folder["path"][0].clone();
    let grants = folder["path"][0]["state"]["directGrants"].as_array_mut();
    grants
        .unwrap()
        .retain(|grant| grant["subjectType"] == "group");
    folder["containerKeks"][0]["containerManifestHistory"] = json!([signed]);
    let (error, _) = office.refusal(&folder);
    assert!(
        error.contains("only for the organization's metadata container"),
        "{error}"
    );
}

/// Another device changed the organization after the page read its directory. The
/// page reads it again when an error says `stale`.
#[test]
fn a_page_behind_the_organization_is_asked_to_read_it_again() {
    for what in ["left", "joined"] {
        let mut office = Office::new(MEMBER_GRP);
        let folder = office.folder();
        office.follows = false;
        let folder = if what == "left" {
            office.remove(ALICE, BOB, MEMBER_GRP);
            office.with_a_new_key(&folder, ALICE)
        } else {
            office.add(BOB, ADMIN_GRP);
            office.with_the_same_key(&folder, (ADMIN_GRP, "admin"))
        };
        let (error, incidents) = office.refusal(&folder);
        assert!(error.contains("is stale"), "{what}: {error}");
        assert_eq!(incidents, 0, "{what}");
    }
}

/// This device has verified the change, but the page has not read it yet.
#[test]
fn a_page_behind_this_device_is_asked_to_read_the_organization_again() {
    let mut office = Office::new(MEMBER_GRP);
    let folder = office.folder();
    let hash = "c".repeat(64);
    let mut storage = HostStoragePort::new(&office.groups.host);
    let _ = advance_principal_policy_checkpoint(
        &mut storage,
        "group",
        MEMBER_GRP,
        ORG_ID,
        9,
        &hash,
        NOW_ISO,
    )
    .unwrap();
    let (error, incidents) = office.refusal(&folder);
    assert!(error.contains("is stale"), "{error}");
    assert_eq!(incidents, 0);
}

/// The server chooses which earlier states it sends along.
#[test]
fn nobody_is_looked_up_for_a_state_that_no_admin_signed() {
    let mut office = Office::new(MEMBER_GRP);
    pin_identity(&office.groups.host, BOB_ID, &office.groups.fx.bob);
    let mut stranger = live_actor(&office.groups.fx.bob, ORG_ID);
    BOB_ID.clone_into(&mut stranger.author.signer_user_id);
    stranger.author.signer_device_id = format!("device:{PHONE_ID}:{}", "a".repeat(64));
    let stray = metadata_folder(&office.groups.host, &stranger, &[]);
    let mut folder = office.folder();
    let mut stray = stray.bundle;
    stray["state"]["containerKeyEpochId"] = json!("an earlier key");
    folder["containerKeks"][0]["containerManifestHistory"] = json!([stray]);
    let asked = office.create(&folder);
    assert_eq!(sealed_with(&asked), key_of(&folder));
}
