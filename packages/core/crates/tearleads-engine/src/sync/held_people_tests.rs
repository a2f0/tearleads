//! The server says who signed a folder, and can make that person up, with the rights that
//! somebody real has. Such a person is stored only with a folder that this device accepts.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync_container_stale_projection_helpers::assert_refused;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_root_plan, signer_keys_for,
};
use crate::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::SyncError;
use super::device_chain::FetchedDeviceChainPages;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::held_people::HeldPeople;
use super::mutations::{
    ContainerRotationPlanInput, ContainerShareRecipient, build_container_rekey_plan,
    rebase_container_writer_projection, unwrap_container_kek_path_for_mutation,
};
use super::named_identity::UnstoredIdentity;
use super::projections_wire::HeldProjectionCitations;
use super::served_organization_tests::{DOCUMENT, document_in};
use super::step_projection_checkpoints::accept_container_projection;
use super::step_recipient_refresh_fixtures::{CLOCK, Folder, stop};
use super::step_recipient_refresh_identity_tests::{
    Here, above_and_below_before, above_and_below_of, identity, introduce, root_key_of,
};
use super::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use super::step_recipient_refresh_user_tests::{read_on_the_page, target_of};
use super::vouched_users::check_named_devices;

const ERIN: &str = "erin";
const FOLDER: &str = "ctr-folder";

/// `folder`, which is shared with `signer`, after they gave it a new key. The planner wants
/// the key from before, which a made-up person does not have. A server seals anything in
/// its place: the signature covers only the hash of the sealed key.
/// `readers` are the people who can open the folder, and the first one opens it here.
fn rekeyed_by(signer: &UserActor, folder: &Value, readers: [&UserActor; 2]) -> Value {
    let keys = readers[0].caller_keys();
    let none = StringMap::new();
    let before =
        unwrap_container_kek_path_for_mutation(&PureRustBulkCrypto, folder, &keys, &none).unwrap();
    let targets = readers.map(|it| (it.target.user_id.clone(), it.target.clone()));
    let leaf = folder["path"].as_array().unwrap().last().unwrap();
    let epoch = leaf["state"]["epoch"].as_u64().unwrap();
    build_container_rekey_plan(
        &PureRustBulkCrypto,
        &mut SplitMixRng(0xDA00 + epoch),
        &ContainerRotationPlanInput {
            projection: folder,
            keyring_entries_override: None,
            author: &signer.author,
            caller_keys: &signer.caller_keys(),
            user_targets: &StringMap::from(targets),
            group_policies: &StringMap::new(),
            known_keks: &before,
            signed_at: SIGNED_AT,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap()
    .writer_projection
}

/// Says who `person` is, and that they have no devices.
fn introduce_signer(person: &UserActor, request: &HttpRequest) -> Option<HttpResponse> {
    let id = &person.author.signer_user_id;
    if request.url.ends_with(&format!("/auth/user-identity/{id}")) {
        let (signing, recovery) = (&person.author.signer_public_key, &person.target.public_key);
        return Some(json_resp(200, &identity(id, signing, recovery)));
    }
    let devices = request.url.contains(&format!("/auth/device-states/{id}"));
    devices.then(|| json_resp(404, &json!({ "error": "User not found" })))
}

/// Erin, and somebody whom the server made up with her ID.
fn two_erins() -> [UserActor; 2] {
    let rng = &mut TestRng(51);
    let [erin, mut invented] = [0, 1].map(|_| UserActor::new(rng, ORG, ERIN, "root"));
    // One key epoch never has two keys, so this one says that hers is newer.
    invented.target.user_key_epoch = 2;
    invented.target.user_device_state_hash = "b".repeat(64);
    [erin, invented]
}

/// What the server sends of `folder` to somebody who cannot open it.
fn public_folder(id: &str, folder: &Value) -> Value {
    let key_epoch = &folder["containerKeks"][0]["containerKeyEpoch"];
    json!({ "containerId": id, "containerKeyEpoch": key_epoch, "path": folder["path"] })
}

impl Here {
    /// Alice's folder, which she has shared with `person`.
    fn folder_shared_with(&self, person: &UserActor) -> Value {
        let root = make_root_plan(&mut TestRng(5), ORG, FOLDER, &self.alice).writer_projection;
        let recipient = ContainerShareRecipient::User {
            target: &person.target,
            access_level: "write",
        };
        let rng = &mut SplitMixRng(9);
        share_container_to(rng, &root, &self.alice, &recipient, SIGNED_AT).0
    }

    /// Reads `folder` from a server that introduces `erin`.
    pub(super) fn read(&mut self, folder: &Value, erin: &UserActor) -> Result<(), SyncError> {
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            introduce_signer(erin, request)
                .unwrap_or_else(|| encode_container_query_response(&[folder]))
        });
        fetch_and_verify_container_projection(
            &mut self.lane,
            &mut self.org.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &mut HeldProjectionCitations::default(),
            FOLDER,
            SIGNED_AT,
        )
        .map(drop)
    }

    /// Reads `document` from a server that introduces `person`.
    fn read_document(&mut self, document: &Value, person: &UserActor) -> Result<(), SyncError> {
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            introduce_signer(person, request)
                .unwrap_or_else(|| encode_document_query_response(document))
        });
        fetch_and_verify_document_projection(
            &mut self.lane,
            &mut self.org.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &mut HeldProjectionCitations::default(),
            DOCUMENT,
            SIGNED_AT,
        )
        .map(drop)
    }

    /// This device accepts `folder`, which Alice has signed.
    fn has_verified(&mut self, folder: &Value) {
        let (signers, none) = (signer_keys_for(&[&self.alice]), StringMap::new());
        accept_container_projection(&mut self.org.storage, folder, &signers, &none, SIGNED_AT)
            .unwrap();
    }
}

/// The signature is valid, but this device has verified another state of the folder.
#[test]
fn a_folder_that_conflicts_with_the_verified_one_introduces_nobody() {
    let mut here = Here::new();
    let [erin, invented] = two_erins();
    let folder = here.folder_shared_with(&erin);
    let newest = rekeyed_by(&here.alice, &folder, [&here.alice, &erin]);
    here.has_verified(&newest);

    let conflicting = rekeyed_by(&invented, &folder, [&here.alice, &invented]);
    let refused = here.read(&conflicting, &invented);
    assert_refused("conflicting", refused, KeyingVerificationCode::Equivocation);
    here.assert_knows_nothing_of(ERIN, "conflicting");

    let next = rekeyed_by(&erin, &newest, [&here.alice, &erin]);
    here.read(&next, &erin).unwrap();
    assert!(here.stored_key(ERIN).is_some());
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
    let [erin, invented] = two_erins();
    let (above, below) = above_and_below_before(&erin.target, &here.alice);
    let below_after = |change: Value| rebase_container_writer_projection(&change, &above).unwrap();
    let newest = rekeyed_by(&here.alice, &below, [&here.alice, &erin]);
    here.has_verified(&below_after(newest));

    let conflicting = rekeyed_by(&invented, &below, [&here.alice, &invented]);
    let conflicting = below_after(conflicting);
    let reads = |request: &HttpRequest| {
        if asks_below(request) {
            return Some(encode_container_query_response(&[&conflicting]));
        }
        introduce_signer(&invented, request)
    };
    let refused = here.repair(&above, reads, needs_a_key_below);
    assert_eq!(refused.writes.len(), 1, "{:?}", refused.result);
    let expected = KeyingVerificationCode::Equivocation;
    assert_refused("conflicting", refused.result, expected);
    here.assert_knows_nothing_of(ERIN, "conflicting");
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
    let [erin, _] = two_erins();
    let (above, _) = above_and_below_of(&erin.target, &here.alice);
    let root = make_root_plan(&mut TestRng(6), ORG, FOLDER, &here.alice).writer_projection;
    let recipient = ContainerShareRecipient::User {
        target: &erin.target,
        access_level: "write",
    };
    let rng = &mut SplitMixRng(9);
    let (folder, _) = share_container_to(rng, &root, &here.alice, &recipient, SIGNED_AT);
    let elsewhere = rekeyed_by(&erin, &folder, [&here.alice, &erin]);
    let reads = |request: &HttpRequest| {
        if String::from_utf8_lossy(&request.body).contains(FOLDER) {
            return Some(encode_container_query_response(&[&elsewhere]));
        }
        introduce_signer(&erin, request)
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
    here.assert_knows_nothing_of(ERIN, "elsewhere");

    // The folder itself is fine.
    here.read(&elsewhere, &erin).unwrap();
    assert!(here.stored_key(ERIN).is_some());
}

/// The server sends a folder along that the document does not rest on, and says that Erin has
/// signed it.
#[test]
fn a_folder_that_a_document_does_not_refer_to_introduces_nobody() {
    let [erin, invented] = two_erins();
    let unrelated = make_root_plan(&mut TestRng(6), ORG, "ctr-unrelated", &invented);
    let unrelated = unrelated.writer_projection;
    let public = public_folder("ctr-unrelated", &unrelated);
    // The document's own folder with a higher number, which does not come after the real one.
    let first = make_root_plan(&mut TestRng(6), ORG, FOLDER, &invented).writer_projection;
    let second = rekeyed_by(&invented, &first, [&invented, &invented]);
    let third = rekeyed_by(&invented, &second, [&invented, &invented]);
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
        let folder = here.folder_shared_with(&erin);
        assert_eq!(folder["path"][0]["state"]["epoch"], 2);
        // It does come after the real one, but it is not the folder's present state.
        let fork = rekeyed_by(&invented, &folder, [&here.alice, &invented]);
        let (field, sent, earlier) = match case {
            "unrelated" => ("documentManifestContainerPaths", &unrelated["path"], &none),
            "higher number" => (
                "documentManifestContainerPaths",
                &third["path"],
                &before_third,
            ),
            "fork" => ("documentManifestContainerPaths", &fork["path"], &none),
            "public" => ("linkedContainerPublicPaths", &public, &none),
            _ => ("authorizingContainerPaths", &unrelated, &none),
        };
        let mut document = document_in(&here.alice, &folder);
        document["documentContainerManifestHistory"] = earlier.clone();
        document[field].as_array_mut().unwrap().push(sent.clone());
        here.read_document(&document, &invented).unwrap();
        here.assert_knows_nothing_of(ERIN, case);
    }
}

/// Erin gave the folder a new key after the document was made, or she made the document.
#[test]
fn a_document_introduces_whoever_changed_its_folder_since() {
    let [erin, _] = two_erins();
    for case in ["folder", "document"] {
        let mut here = Here::new();
        let folder = here.folder_shared_with(&erin);
        let mut document = document_in(&here.alice, &folder);
        if case == "folder" {
            let newest = rekeyed_by(&erin, &folder, [&here.alice, &erin]);
            document["authorizingContainerPaths"] = json!([newest]);
        } else {
            document = document_in(&erin, &folder);
        }
        here.read_document(&document, &erin).unwrap();
        assert!(here.stored_key(ERIN).is_some(), "{case}");
    }
}

/// This device cannot open one of the document's folders, so the server sends only the states
/// of that one. They have to come after the state that this device has verified before.
#[test]
fn a_public_folder_that_conflicts_with_the_verified_one_introduces_nobody() {
    let mut here = Here::new();
    let [erin, invented] = two_erins();
    let folder = here.folder_shared_with(&erin);
    let open = make_root_plan(&mut TestRng(7), ORG, "ctr-open", &here.alice).writer_projection;
    let document_with = |newest: &Value| {
        let mut document = document_in(&here.alice, &folder);
        document["authorizingContainerPaths"] = json!([open]);
        document["documentContainerManifestHistory"] =
            newest["containerKeks"][0]["containerManifestHistory"].clone();
        document["linkedContainerPublicPaths"] = json!([public_folder(FOLDER, newest)]);
        document
    };
    let newest = rekeyed_by(&here.alice, &folder, [&here.alice, &erin]);
    let fork = rekeyed_by(&invented, &folder, [&here.alice, &invented]);
    let next = rekeyed_by(&erin, &newest, [&here.alice, &erin]);
    let (conflicting, honest) = (document_with(&fork), document_with(&next));
    here.has_verified(&newest);

    here.read_document(&conflicting, &invented).unwrap();
    here.assert_knows_nothing_of(ERIN, "conflicting");
    here.read_document(&honest, &erin).unwrap();
    assert!(here.stored_key(ERIN).is_some());
}

/// Somebody is held back, and the lane reads a newer list of their devices meanwhile.
#[test]
fn devices_that_were_read_further_meanwhile_stay() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let served = identity(dana.user_id, &dana.root_sign_pk, &dana.root_rec_pk);
    let origin = "https://api.tearleads.test";
    let mut person = UnstoredIdentity::served(origin, dana.user_id, &served, SIGNED_AT).unwrap();
    person
        .add_devices(FetchedDeviceChainPages {
            links: vec![dana.link1.clone()],
            server_head_version: None,
            server_head_hash: None,
        })
        .unwrap();
    let named = [dana.hash1.clone()];
    let vouched = check_named_devices(&person.histories, dana.user_id, &named).unwrap();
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
