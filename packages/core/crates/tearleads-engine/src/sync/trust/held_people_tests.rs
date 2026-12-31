//! The server says who signed a folder, and can make that person up, with the rights that
//! somebody real has. Such a person is stored only with a folder that this device accepts.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::assert_refused;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::HeldPeople;
use crate::sync::SyncError;
use crate::sync::device_chain::FetchedDeviceChainPages;
use crate::sync::held_people_fixtures::{FOLDER, public_folder, rekeyed_by, shared_by, two_danas};
use crate::sync::mutations::{ContainerShareRecipient, rebase_container_writer_projection};
use crate::sync::named_identity::UnstoredIdentity;
use crate::sync::step_projection_checkpoints::record_keying_security_incident;
use crate::sync::step_recipient_refresh_fixtures::{Folder, stop};
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{
    Here, above_and_below_before, above_and_below_of, identity, introduce, introduce_signer,
    root_key_of,
};
use crate::sync::steps::repair::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{read_on_the_page, target_of};
use crate::sync::trust::parse::auth_parse::UserIdentityResponseWire;
use crate::sync::trust::served_organization_tests::{DOCUMENT, document_in};
use crate::sync::vouched_users::{check_named_devices, of_devices};

/// The signature is valid, but this device has verified another state of the folder.
#[test]
fn a_folder_that_conflicts_with_the_verified_one_introduces_nobody() {
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let newest = rekeyed_by(&here.alice, &folder, [&here.alice, &dana.actor]);
    here.has_verified(&newest);

    let readers = [&here.alice, &invented.actor];
    let conflicting = rekeyed_by(&invented.actor, &folder, readers);
    let refused = here.read(&conflicting, |request| invented.introduce(request));
    assert_refused("conflicting", refused, KeyingVerificationCode::Equivocation);
    here.assert_knows_nothing_of(dana.id(), "conflicting");

    let next = rekeyed_by(&dana.actor, &newest, [&here.alice, &dana.actor]);
    here.read(&next, |request| dana.introduce(request)).unwrap();
    assert!(here.stored_key(dana.id()).is_some());
}

/// The server puts a folder of its own in the place of the one that needs a new key, and
/// shares it with a Dana whom it made up.
#[test]
fn a_refused_folder_does_not_vouch_for_whom_it_names() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let stranger = UserActor::new(&mut TestRng(52), ORG, "stranger", "root");
    let shared_by = |owner: &UserActor, person: &DeviceChainFixture| {
        let recipient = ContainerShareRecipient::User {
            target: &target_of(person),
            access_level: "write",
        };
        Folder::new(owner, &recipient, FOLDER)
    };
    let folder = shared_by(&here.alice, &dana);
    here.has_verified(&folder.current);

    let replaced = shared_by(&stranger, &invented).needs_key;
    let reads = |request: &HttpRequest| {
        introduce_signer(&stranger, request).or_else(|| introduce(&invented, request))
    };
    let refused = here.repair(&replaced, reads, stop);
    assert_eq!(refused.writes.len(), 0, "{:?}", refused.result);
    assert!(matches!(refused.result, Err(SyncError::Keying(_))));
    here.assert_knows_nothing_of("stranger", "replaced");
    here.assert_knows_nothing_of(dana.user_id, "replaced");

    let done = here.repair(&folder.needs_key, |request| introduce(&dana, request), stop);
    assert_eq!(done.writes.len(), 1, "{:?}", done.result);
    assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
}

/// The same for a folder below, which the server says needs a new key as well.
#[test]
fn a_folder_below_that_conflicts_with_the_verified_one_introduces_nobody() {
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let (above, below) = above_and_below_before(&dana.actor.target, &here.alice);
    let below_after = |change: Value| rebase_container_writer_projection(&change, &above).unwrap();
    let newest = rekeyed_by(&here.alice, &below, [&here.alice, &dana.actor]);
    here.has_verified(&below_after(newest));

    let readers = [&here.alice, &invented.actor];
    let conflicting = below_after(rekeyed_by(&invented.actor, &below, readers));
    let reads = |request: &HttpRequest| {
        if asks_below(request) {
            return Some(encode_container_query_response(&[&conflicting]));
        }
        invented.introduce(request)
    };
    let refused = here.repair(&above, reads, needs_a_key_below);
    assert_eq!(refused.writes.len(), 1, "{:?}", refused.result);
    let expected = KeyingVerificationCode::Equivocation;
    assert_refused("conflicting", refused.result, expected);
    here.assert_knows_nothing_of(dana.id(), "conflicting");
}

/// The server signs a folder itself, and shares it with a Dana whom it made up. It says
/// that this is the folder below, which needs a new key as well.
#[test]
fn a_folder_from_elsewhere_introduces_nobody() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    for organization in ["org-elsewhere", ORG] {
        let mut here = Here::new();
        let (above, below) = above_and_below_of(&target_of(&dana), &here.alice);
        let rng = &mut TestRng(52);
        let stranger = UserActor::new(rng, organization, "stranger", "root");
        let root = make_root_plan(rng, organization, "ctr-below", &stranger).writer_projection;
        let target = target_of(&invented);
        let recipient = ContainerShareRecipient::User {
            target: &target,
            access_level: "write",
        };
        let rng = &mut SplitMixRng(9);
        let (elsewhere, _) = share_container_to(rng, &root, &stranger, &recipient, SIGNED_AT);
        let reads = |request: &HttpRequest| {
            if asks_below(request) {
                return Some(encode_container_query_response(&[&elsewhere]));
            }
            introduce_signer(&stranger, request).or_else(|| introduce(&invented, request))
        };
        let refused = here.repair(&above, reads, needs_a_key_below);
        assert_eq!(refused.writes.len(), 1, "{:?}", refused.result);
        assert!(refused.result.is_err(), "{organization}");
        here.assert_knows_nothing_of("stranger", organization);
        here.assert_knows_nothing_of(dana.user_id, organization);

        let honest = |request: &HttpRequest| {
            if asks_below(request) {
                return Some(encode_container_query_response(&[&below]));
            }
            introduce(&dana, request)
        };
        let done = here.repair(&above, honest, needs_a_key_below);
        assert_eq!(done.writes.len(), 2, "{:?}", done.result);
        assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
    }
}

/// The server names a real folder as well. It is in the same organization, but it is not
/// below the one that gets a new key.
#[test]
fn a_real_folder_that_is_not_below_introduces_nobody() {
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let (above, _) = above_and_below_of(&dana.actor.target, &here.alice);
    let folder = shared_by(&here.alice, FOLDER, &dana.actor);
    let elsewhere = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    let reads = |request: &HttpRequest| {
        if String::from_utf8_lossy(&request.body).contains(FOLDER) {
            return Some(encode_container_query_response(&[&elsewhere]));
        }
        dana.introduce(request)
    };
    let refused = here.repair(&above, reads, |_| {
        json_resp(
            409,
            &json!({
                "error": "descendants", "code": "container_descendant_rekeys_required",
                "requiredContainerIds": [FOLDER],
            }),
        )
    });
    assert_eq!(refused.writes.len(), 1, "{:?}", refused.result);
    let refusal = refused.result.unwrap_err().to_string();
    assert!(refusal.contains("does not sit below"), "{refusal}");
    here.assert_knows_nothing_of(dana.id(), "elsewhere");

    // The folder itself is fine.
    here.read(&elsewhere, |request| dana.introduce(request))
        .unwrap();
    assert!(here.stored_key(dana.id()).is_some());
}

/// The server sends a folder along that the document does not rest on, and says that Dana has
/// signed it.
#[test]
fn a_folder_that_a_document_does_not_refer_to_introduces_nobody() {
    let [dana, invented] = two_danas(ORG);
    let forger = &invented.actor;
    // The document's own folder with a higher number, which does not come after the real one.
    let first = make_root_plan(&mut TestRng(6), ORG, FOLDER, forger).writer_projection;
    let second = rekeyed_by(forger, &first, [forger, forger]);
    let third = rekeyed_by(forger, &second, [forger, forger]);
    assert_eq!(third["path"][0]["state"]["epoch"], 3);
    let before_third = json!([first["path"][0], second["path"][0]]);
    let none = json!([]);
    for case in [
        "unrelated",
        "higher number",
        "fork",
        "public",
        "authorizing",
    ] {
        let mut here = Here::new();
        let folder = here.folder_shared_with(&dana.actor);
        assert_eq!(folder["path"][0]["state"]["epoch"], 2);
        // Alice made this one too.
        let shared = shared_by(&here.alice, "ctr-unrelated", forger);
        let mut before = shared["containerKeks"][0]["containerManifestHistory"].clone();
        before
            .as_array_mut()
            .unwrap()
            .push(shared["path"][0].clone());
        let unrelated = rekeyed_by(forger, &shared, [&here.alice, forger]);
        let public = public_folder("ctr-unrelated", &unrelated);
        // It does come after the real one, but it is not the folder's present state.
        let fork = rekeyed_by(forger, &folder, [&here.alice, forger]);
        let (field, sent, earlier) = match case {
            "unrelated" => (
                "documentManifestContainerPaths",
                &unrelated["path"],
                &before,
            ),
            "higher number" => (
                "documentManifestContainerPaths",
                &third["path"],
                &before_third,
            ),
            "fork" => ("documentManifestContainerPaths", &fork["path"], &none),
            "public" => ("linkedContainerPublicPaths", &public, &before),
            _ => ("authorizingContainerPaths", &unrelated, &none),
        };
        let mut document = document_in(&here.alice, &folder);
        document["documentContainerManifestHistory"] = earlier.clone();
        document[field].as_array_mut().unwrap().push(sent.clone());
        let read = here.read_document(&document, &invented);
        if matches!(case, "public" | "authorizing") {
            assert!(
                read.expect_err(case).to_string().contains("not linked to"),
                "{case}"
            );
        } else {
            read.unwrap();
        }
        here.assert_knows_nothing_of(dana.id(), case);
    }
}

/// Dana gave the folder a new key after the document was made, or she made the document.
#[test]
fn a_document_introduces_whoever_changed_its_folder_since() {
    let [dana, _] = two_danas(ORG);
    for case in ["folder", "document"] {
        let mut here = Here::new();
        let folder = here.folder_shared_with(&dana.actor);
        let mut document = document_in(&here.alice, &folder);
        if case == "folder" {
            let newest = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
            document["authorizingContainerPaths"] = json!([newest]);
        } else {
            document = document_in(&dana.actor, &folder);
        }
        here.read_document(&document, &dana).unwrap();
        assert!(here.stored_key(dana.id()).is_some(), "{case}");
    }
}

/// This device cannot open one of the document's folders, so the server sends only the states
/// of that one. They have to come after the state that this device has verified before.
#[test]
fn a_public_folder_that_conflicts_with_the_verified_one_is_refused() {
    let mut here = Here::new();
    let [dana, invented] = two_danas(ORG);
    let folder = here.folder_shared_with(&dana.actor);
    let document_with =
        |newest: &Value| here.document_beside(DOCUMENT, &here.alice, &folder, newest);
    let newest = rekeyed_by(&here.alice, &folder, [&here.alice, &dana.actor]);
    let readers = [&here.alice, &invented.actor];
    let fork = document_with(&rekeyed_by(&invented.actor, &folder, readers));
    let readers = [&here.alice, &dana.actor];
    // Dana can have signed the fork herself.
    let [old, next] = [&folder, &newest].map(|it| rekeyed_by(&dana.actor, it, readers));
    let (old, honest) = (document_with(&old), document_with(&next));
    let older = document_with(&folder);
    here.has_verified(&newest);

    let refused = here.read_document(&older, &dana);
    assert_refused("older", refused, KeyingVerificationCode::Rollback);
    here.assert_knows_nothing_of(dana.id(), "older");
    for (conflicting, person) in [(&fork, &invented), (&old, &dana)] {
        let refused = here.read_document(conflicting, person);
        assert_refused("conflicting", refused, KeyingVerificationCode::Equivocation);
        here.assert_knows_nothing_of(dana.id(), "conflicting");
    }
    here.read_document(&honest, &dana).unwrap();
    assert!(here.stored_key(dana.id()).is_some());
}

/// Somebody is held back, and the lane reads a newer list of their devices meanwhile.
#[test]
fn devices_that_were_read_further_meanwhile_stay() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let origin = "https://api.tearleads.test";
    let served = identity(
        origin,
        dana.user_id,
        &dana.root_sign_pk,
        &dana.root_sign_priv,
        &dana.root_rec_pk,
    );
    let mut person = UnstoredIdentity::served_for_org(
        origin,
        None,
        dana.user_id,
        UserIdentityResponseWire::from_wire(&served),
        SIGNED_AT,
    )
    .unwrap();
    person
        .add_devices(FetchedDeviceChainPages {
            links: vec![dana.link1.clone()],
            server_head_version: None,
            server_head_hash: None,
        })
        .unwrap();
    let named = [dana.hash1.clone()];
    let vouched = check_named_devices(None, &person.histories, dana.user_id, &named).unwrap();
    let held = HeldPeople::of(person);

    let storage = &mut here.org.storage;
    pin_fixture_root_identity(storage, &dana);
    let newer = read_on_the_page(&dana, true, storage);
    let lane = &mut here.lane;
    lane.register_synced_user_chain(&dana.root_sign_pk, &newer)
        .unwrap();
    held.store_in(storage, &vouched)
        .unwrap()
        .register(lane)
        .unwrap();
    let target = lane.user_targets().get(dana.user_id).unwrap();
    assert_eq!(target.user_device_state_hash, dana.hash2);
}

/// Whoever handles a refusal of somebody's devices may know only what it was doing itself. All
/// of them add to the one incident of that person.
#[test]
fn a_refusal_of_devices_is_recorded_under_their_user() {
    let mut here = Here::new();
    let storage = &mut here.org.storage;
    let dana = build_device_chain_fixture();
    let origin = "https://api.example";
    let served = identity(
        origin,
        dana.user_id,
        &dana.root_sign_pk,
        &dana.root_sign_priv,
        &dana.root_rec_pk,
    );
    let mut person = UnstoredIdentity::served_for_org(
        origin,
        None,
        dana.user_id,
        UserIdentityResponseWire::from_wire(&served),
        SIGNED_AT,
    )
    .unwrap();
    person
        .add_devices(FetchedDeviceChainPages {
            links: vec![dana.link1.clone()],
            server_head_version: None,
            server_head_hash: None,
        })
        .unwrap();
    let not_named = check_named_devices(None, &person.histories, dana.user_id, &["f".repeat(64)]);
    let refusal = KeyingRefusal::verification(KeyingVerificationCode::HashMismatch, "forked");
    let marked = of_devices(dana.user_id, SyncError::Keying(refusal));
    // Whoever marks it again does not know better.
    let marked = of_devices("somebody-else", marked);
    let subject = crate::sync::step_projection_checkpoints::KeyingIncidentSubject {
        trust_domain: Some(origin),
        operation: "document.sync",
        object_kind: "document",
        object_id: Some(DOCUMENT),
        organization_id: None,
    };
    for err in [not_named.err().unwrap(), marked] {
        record_keying_security_incident(storage, &subject, &err, SIGNED_AT);
    }
    let incidents = list_security_incidents(storage, 10).unwrap();
    let [incident] = incidents.as_slice() else {
        panic!("{incidents:?}");
    };
    assert_eq!(incident.operation, "container.recipient.verify");
    let about = (incident.object_kind.as_str(), incident.object_id.as_deref());
    assert_eq!(about, ("user", Some(dana.user_id)));
    assert_eq!(incident.occurrence_count, 2);
}
