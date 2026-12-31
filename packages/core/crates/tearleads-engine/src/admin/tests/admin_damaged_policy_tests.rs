//! A policy that this device has stored does not match what its state signs.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_sqlite::NativeSqliteConnection;

use super::admin_group_commit_fixtures::{ORG, TEAM};
use super::admin_policy_history_page_fixtures::{World, new_device};
use crate::admin::policy_history::VerifiedPrincipalHistorySummary;
use crate::admin::policy_history::parse::CurrentBundlePartsWire;
use crate::admin::policy_history_bundle::{
    VerifiedCurrentBundle, verify_and_build_current_bundle, whole_history_of,
};
use crate::admin::policy_history_directory::organization_names;
use crate::admin::policy_history_persist::store_verified_policy;
use crate::admin::policy_snapshot::check_covered_by_state;
use crate::test_support::TempTestDir;

const DAMAGES: [(&str, &str); 6] = [
    ("current_state_json", "{"),
    ("current_payload_json", r#"{"ciphertext":"another"}"#),
    ("current_projection_json", "[]"),
    ("current_grants_json", "[]"),
    ("current_member_envelopes_json", "[]"),
    ("previous_states_json", "[]"),
];

fn stored<S: StoragePort>(device: &mut S) -> PrincipalPolicyBundle {
    let stored = get_current_principal_policy_bundle(device, "group", TEAM);
    stored.unwrap().unwrap()
}

fn write_column<S: StoragePort>(device: &mut S, principal_id: &str, column: &str, text: &str) {
    let sql =
        format!(r#"UPDATE "principal_policy_bundles" SET {column} = ?1 WHERE principal_id = ?2"#);
    let bindings = [text, principal_id].map(|it| SqlValue::Text(it.to_owned()));
    let bindings = bindings.to_vec();
    let _ = device.exec(&SqlQuery { sql, bindings }).unwrap();
}

/// A device that has read the organization and Team, and then damaged Team's `column`.
fn damaged_device(
    dir: &TempTestDir,
    world: &mut World,
    column: &str,
    text: &str,
) -> NativeSqliteConnection {
    let mut device = new_device(dir);
    world.copy_to(&mut device, "organization", ORG);
    world.copy_to(&mut device, "group", TEAM);
    let whole = stored(&mut device);
    write_column(&mut device, TEAM, column, text);
    assert_ne!(stored(&mut device), whole, "{column}");
    device
}

/// A device that holds Team asks only for the newest state of the organization.
#[test]
fn a_damaged_policy_is_read_from_the_server_again() {
    let of_team = |asked: &[String]| asked.iter().any(|path| path.contains(TEAM));
    for (column, text) in DAMAGES {
        let mut world = World::with_team();
        let mut server = world.server();
        let read = world.group_read(&server, TEAM);
        let shown = server.read(&mut world.org.storage, read).unwrap();
        assert!(!of_team(&server.asked), "{:?}", server.asked);

        let dir = TempTestDir::new("damaged-policy");
        let mut device = damaged_device(&dir, &mut world, column, text);
        world.serve_whole(&mut server, TEAM);
        for is_damaged in [true, false] {
            server.asked.clear();
            let read = world.group_read(&server, TEAM);
            assert_eq!(server.read(&mut device, read).unwrap(), shown, "{column}");
            // The first read has stored it again.
            let asked = &server.asked;
            assert_eq!(of_team(asked), is_damaged, "{column}: {asked:?}");
        }
    }
}

/// The directory of the organization says which group is Admins. Here somebody wrote Team in.
#[test]
fn a_directory_that_the_organization_has_not_signed_says_nothing() {
    let dir = TempTestDir::new("unsigned-directory");
    let device = &mut new_device(&dir);
    let mut world = World::with_team();
    world.copy_to(device, "organization", ORG);
    let team = whole_history_of(&stored(&mut world.org.storage)).unwrap();
    assert!(organization_names(device, ORG, &team.head).unwrap());
    let held = get_current_principal_policy_bundle(device, "organization", ORG);
    let mut payload: Value =
        serde_json::from_str(&held.unwrap().unwrap().current_payload_json).unwrap();
    let directory = decode_canonical_base64(payload["ciphertext"].as_str().unwrap()).unwrap();
    let mut directory: Value = serde_json::from_slice(&directory).unwrap();
    directory["adminGroupId"] = json!(TEAM);
    payload["ciphertext"] = json!(encode_canonical_base64(directory.to_string().as_bytes()));
    write_column(device, ORG, "current_payload_json", &payload.to_string());
    assert!(!organization_names(device, ORG, &team.head).unwrap());
}

/// A caller is told only that the policy is stale, whatever does not match.
#[test]
fn every_part_of_a_stored_policy_is_checked() {
    let mut world = World::with_team();
    let whole = whole_history_of(&stored(&mut world.org.storage)).unwrap();
    let bundle = whole.current_bundle.clone().unwrap();
    for (part, value, reason) in [
        (
            "/currentState/keyEpoch",
            json!(9),
            "does not match its hash",
        ),
        (
            "/currentProjection/0/userId",
            json!("somebody-else"),
            "membershipRoot",
        ),
        (
            "/currentProjection/0/identityBundleFingerprint",
            json!("f".repeat(64)),
            "projectionRoot",
        ),
        ("/currentGrants/0/accessLevel", json!("admin"), "grantRoot"),
        (
            "/currentPayload/ciphertext",
            json!("another"),
            "payloadCiphertextHash",
        ),
        (
            "/currentMemberEnvelopes/envelopes/0/userKeyEpoch",
            json!(9),
            "memberEnvelopesRoot",
        ),
    ] {
        let mut edited = bundle.clone();
        *edited.pointer_mut(part).unwrap() = value;
        let rebuilt = verify_and_build_current_bundle(CurrentBundlePartsWire {
            state: &edited["currentState"],
            projection: &edited["currentProjection"],
            grants: &edited["currentGrants"],
            payload: edited.get("currentPayload"),
            member_envelopes: edited.get("currentMemberEnvelopes"),
        });
        let checked = rebuilt.and_then(|current_bundle| {
            check_covered_by_state(&VerifiedPrincipalHistorySummary {
                current_bundle: current_bundle.map(VerifiedCurrentBundle::into_value),
                ..whole.clone()
            })
        });
        let error = checked.unwrap_err().to_string();
        assert!(error.contains(reason), "{part}: {error}");
    }
}

/// The version of a damaged policy need not be readable.
#[test]
fn a_verified_policy_takes_the_place_of_a_damaged_one() {
    for (column, text) in DAMAGES {
        for moves_on in [false, true] {
            let mut world = World::with_team();
            let dir = TempTestDir::new("damaged-policy-replaced");
            let mut device = damaged_device(&dir, &mut world, column, text);
            if moves_on {
                world.move_on(false);
            }
            let newest = stored(&mut world.org.storage);
            let version = if moves_on { 4 } else { 3 };
            store_verified_policy(&mut device, ORG, &newest, version).unwrap();
            assert_eq!(stored(&mut device), newest, "{column} {moves_on}");
        }
    }
}
