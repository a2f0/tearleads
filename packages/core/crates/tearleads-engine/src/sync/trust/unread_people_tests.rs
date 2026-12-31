//! A folder keeps its people when it moves, and each of them gets its new key. If another
//! device of the account has shared the folder, this one may never have read their keys.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::editing::move_container;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    device_chain_fixture_for, pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{TestRng, seed_container};

use crate::sync::mutations::{
    ContainerMutationAuthor, ContainerShareRecipient, UserEncryptionTarget,
    replay_container_move_intent,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{CLOCK, Repaired, stop};
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{
    Here, introduce, root_key_of,
};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    answer, opened, read_on_the_page, target_of,
};
use crate::sync::{SyncError, hex_lower};

#[path = "unread_people_guard_tests.rs"]
pub(crate) mod guards;

const MOVED: &str = "ctr-moved";
const SHELF: &str = "ctr-shelf";

/// Dana once she removed a device, which gave her a new key.
fn newer_target_of(dana: &DeviceChainFixture) -> UserEncryptionTarget {
    let key = derive_user_encryption_key_pair(&dana.ep2_secret)
        .unwrap()
        .public_key;
    UserEncryptionTarget {
        user_device_state_hash: dana.hash2.clone(),
        user_key_epoch: 2,
        key_fingerprint: hex_lower(&sha256_bytes(&key)),
        public_key: key,
        ..target_of(dana)
    }
}

fn shared(folder: &Value, alice: &UserActor, target: &UserEncryptionTarget) -> Value {
    let recipient = ContainerShareRecipient::User {
        target,
        access_level: "write",
    };
    share_container_to(&mut SplitMixRng(7), folder, alice, &recipient, SIGNED_AT).0
}

/// Dana at her first device, which signs what she does.
fn at_her_device(dana: &DeviceChainFixture) -> UserActor {
    let device = &dana.link1["addedDeviceKeys"][0];
    let signing = device["signingPublicKey"].as_str().unwrap();
    let id = device["deviceId"].as_str().unwrap();
    UserActor {
        author: ContainerMutationAuthor {
            organization_id: ORG.to_owned(),
            signer_user_id: dana.user_id.to_owned(),
            signer_device_id: format!("device:{id}:{}", dana.hash1),
            signer_public_key: decode_canonical_base64(signing).unwrap(),
            signer_secret_key: Zeroizing::new(dana.dev_sign_priv.clone()),
        },
        target: target_of(dana),
        kem_sk: Zeroizing::new(
            derive_user_encryption_key_pair(&dana.ep1_secret)
                .unwrap()
                .secret_key
                .to_vec(),
        ),
    }
}

/// What the server says to a move until it carries new keys for `folders`.
fn needs_keys_for<'a>(folders: &'a [&'a str]) -> impl Fn(&Value) -> HttpResponse + 'a {
    move |body| match body["containerRekeys"].as_array() {
        Some(carried) if carried.len() == folders.len() => stop(body),
        _ => json_resp(
            409,
            &json!({
                "error": "descendants", "code": "container_descendant_rekeys_required",
                "requiredContainerIds": folders,
            }),
        ),
    }
}

/// The folder that moves, before it is shared with anybody.
fn private_folder(alice: &UserActor) -> Value {
    let root = make_root_plan(&mut TestRng(5), ORG, "ctr-root", alice).writer_projection;
    folder_in(&mut SplitMixRng(6), &root, MOVED, alice)
}

impl Here {
    /// Sends the queued move of the first of `folders`. The server has all of them, and
    /// `people` says who somebody is.
    fn send_move(
        &mut self,
        folders: &[&Value],
        people: impl Fn(&HttpRequest) -> Option<HttpResponse>,
        mut answer: impl FnMut(&Value) -> HttpResponse,
    ) -> Repaired {
        let target = make_root_plan(&mut TestRng(8), ORG, SHELF, &self.alice).writer_projection;
        let (storage, rng) = (&mut self.org.storage, &mut SplitMixRng(0x30E));
        let lane = LocalIntentLane::ContainerMove;
        if get_local_intent(storage, lane, MOVED).unwrap().is_none() {
            seed_container(storage, "ctr-root", ORG, None, true);
            for id in [MOVED, SHELF] {
                seed_container(storage, id, ORG, Some("ctr-root"), false);
            }
            let _ = move_container(storage, rng, MOVED, SHELF, SIGNED_AT).unwrap();
        }
        let intent = get_local_intent(storage, lane, MOVED).unwrap().unwrap();
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if let Some(person) = people(request) {
                return person;
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let Some(asked) = body["containerIds"].as_array() else {
                return answer(&body);
            };
            let served = |id: &Value| {
                let mut all = folders.iter().copied().chain([&target]);
                all.find(|folder| folder["containerId"] == *id).unwrap()
            };
            let found: Vec<&Value> = asked.iter().map(served).collect();
            encode_container_query_response(&found)
        });
        let mut client = authed_mock_client(&mut http, &CLOCK);
        let mut held = HeldProjectionCitations::default();
        let mut ports = crate::sync::MutationPorts::new(
            &mut self.lane,
            storage,
            &mut client,
            &PureRustBulkCrypto,
            rng,
            &mut held,
        );
        let result = replay_container_move_intent(&mut ports, &intent, SIGNED_AT);
        Repaired::new(http.requests, result.map(drop))
    }
}

#[test]
fn a_move_reads_whom_the_folder_is_shared_with() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let folder = shared(&private_folder(&here.alice), &here.alice, &target_of(&dana));

    let refused = here.send_move(&[&folder], |request| introduce(&invented, request), stop);
    assert_eq!((refused.reads.len(), refused.writes.len()), (2, 0));
    assert!(refused.result.is_err());
    here.assert_knows_nothing_of(dana.user_id, "invented");

    let honest = here.send_move(&[&folder], |request| introduce(&dana, request), stop);
    let counts = (honest.reads.len(), honest.writes.len());
    assert_eq!(counts, (2, 1), "{:?}", honest.result);
    assert_eq!(opened(&honest.writes, &dana.ep1_secret), 1);
    assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
}

/// The removed device still has Dana's older key. The folder shows that there is a newer one,
/// so a server that hands out the older one gets no request.
#[test]
fn a_move_wraps_no_key_for_an_older_state_than_the_folder_names() {
    let dana = build_device_chain_fixture();
    for is_known in [false, true] {
        let mut here = Here::new();
        if is_known {
            pin_fixture_root_identity(&mut here.org.storage, &dana);
            let _ = read_on_the_page(&dana, false, &mut here.org.storage);
            here.lane.register_user_target(target_of(&dana));
        }
        let folder = private_folder(&here.alice);
        let folder = shared(&folder, &here.alice, &newer_target_of(&dana));
        let served = |removed: bool| {
            let dana = &dana;
            move |request: &HttpRequest| {
                answer(dana, removed, request).or_else(|| introduce(dana, request))
            }
        };

        let withheld = here.send_move(&[&folder], served(false), stop);
        let case = format!("known: {is_known}, {:?}", withheld.result);
        assert!(withheld.result.is_err(), "{case}");
        assert_eq!(withheld.writes.len(), 0, "{case}");

        let honest = here.send_move(&[&folder], served(true), stop);
        let case = format!("known: {is_known}, {:?}", honest.result);
        assert_eq!(honest.writes.len(), 1, "{case}");
        let keys = [&dana.ep1_secret, &dana.ep2_secret];
        let opened = keys.map(|key| opened(&honest.writes, key));
        assert_eq!(opened, [0, 1], "{case}");
    }
}

/// The folders below get a new key in the same request. Whoever they are shared with is read
/// at once, as every attempt costs two requests.
#[test]
fn a_move_reads_whom_the_folders_below_are_shared_with() {
    let dana = build_device_chain_fixture();
    let erin = device_chain_fixture_for("33333333-3333-4333-8333-333333333333", 0x50);
    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    let below = [("ctr-danas", &dana), ("ctr-erins", &erin)].map(|(id, person)| {
        let folder = folder_in(&mut SplitMixRng(9), &moved, id, &here.alice);
        shared(&folder, &here.alice, &target_of(person))
    });
    let people = |request: &HttpRequest| {
        let person = [&dana, &erin]
            .into_iter()
            .find(|it| request.url.contains(it.user_id));
        introduce(person?, request)
    };
    let answer = needs_keys_for(&["ctr-danas", "ctr-erins"]);

    let sent = here.send_move(&[&moved, &below[0], &below[1]], people, answer);
    let counts = (sent.reads.len(), sent.writes.len());
    assert_eq!(counts, (4, 3), "{:?}", sent.result);
    for person in [&dana, &erin] {
        assert_eq!(here.stored_key(person.user_id), Some(root_key_of(person)));
    }
    // Both fixtures have the same key.
    assert_eq!(opened(&sent.writes, &dana.ep1_secret), 2);
}

/// Dana made the lowest folder. The server sends it with its refusal of the first request, so
/// nobody has looked up who signed it by then.
#[test]
fn a_move_reads_who_signed_the_folders_below() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    let shared_below = folder_in(&mut SplitMixRng(9), &moved, "ctr-shared", &here.alice);
    let shared_below = shared(&shared_below, &here.alice, &target_of(&dana));
    let danas = folder_in(
        &mut SplitMixRng(10),
        &shared_below,
        "ctr-danas",
        &at_her_device(&dana),
    );
    let danas_two = folder_in(
        &mut SplitMixRng(11),
        &shared_below,
        "ctr-danas-2",
        &at_her_device(&dana),
    );
    let folders = [&moved, &shared_below, &danas, &danas_two];
    let answer = || needs_keys_for(&["ctr-shared", "ctr-danas", "ctr-danas-2"]);

    let refused = here.send_move(&folders, |request| introduce(&invented, request), answer());
    assert_eq!(refused.writes.len(), 1, "{:?}", refused.result);
    assert!(refused.result.is_err());
    here.assert_knows_nothing_of(dana.user_id, "invented");

    let queries = std::cell::Cell::new(0_usize);
    let track = |request: &HttpRequest| {
        if request.url.ends_with("/query") {
            queries.set(queries.get() + 1);
        }
        introduce(&dana, request)
    };
    let honest = here.send_move(&folders, track, answer());
    assert_eq!(honest.writes.len(), 3, "{:?}", honest.result);
    // Initial pair + first 409 batch + ONE batched unread-signer fetch + retry 409 batch.
    assert_eq!(queries.get(), 4, "unread signers must batch into one query");
    let carried = honest.writes[2].body.as_ref().unwrap()["containerRekeys"].as_array();
    assert_eq!(carried.unwrap().len(), 3);
    assert_eq!(opened(&honest.writes, &dana.ep1_secret), 1);
    assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
}

/// The server names another folder with every refusal, each shared with somebody else.
#[test]
fn a_move_is_not_planned_again_without_end() {
    const PEOPLE: [&str; 6] = [
        "31111111-1111-4111-8111-111111111111",
        "32222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
        "34444444-4444-4444-8444-444444444444",
        "35555555-5555-4555-8555-555555555555",
        "36666666-6666-4666-8666-666666666666",
    ];
    let mut seed = 0;
    let people = PEOPLE.map(|id| {
        seed += 8;
        device_chain_fixture_for(id, seed)
    });
    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    let below = people.each_ref().map(|person| {
        let folder = folder_in(&mut SplitMixRng(9), &moved, person.user_id, &here.alice);
        shared(&folder, &here.alice, &target_of(person))
    });
    let folders = Vec::from_iter(std::iter::once(&moved).chain(&below));
    let introduced = |request: &HttpRequest| {
        let person = people.iter().find(|it| request.url.contains(it.user_id));
        introduce(person?, request)
    };
    let mut next = PEOPLE.iter();
    let another = |body: &Value| match next.next() {
        Some(id) => needs_keys_for(&[id])(&json!({ "refused": body })),
        None => stop(body),
    };

    let sent = here.send_move(&folders, introduced, another);
    // The first try and four more, each for one person.
    let counts = (sent.writes.len(), sent.reads.len());
    assert_eq!(counts, (5, 8), "{:?}", sent.result);
    assert!(matches!(sent.result, Err(SyncError::PeopleUnread(_))));
    assert_eq!(opened(&sent.writes, &people[0].ep1_secret), 0);
}

/// The server asks for a new key of a folder that does not lie below the one that moves,
/// whether shared with or signed by an unread user.
#[test]
fn a_folder_beside_the_moved_one_gets_no_key() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    let root = make_root_plan(&mut TestRng(5), ORG, "ctr-root", &here.alice).writer_projection;
    let beside_shared = folder_in(&mut SplitMixRng(9), &root, "ctr-beside", &here.alice);
    let beside_shared = shared(&beside_shared, &here.alice, &target_of(&dana));
    let beside_signed = folder_in(
        &mut SplitMixRng(10),
        &beside_shared,
        "ctr-beside-signed",
        &at_her_device(&dana),
    );

    let people = |request: &HttpRequest| introduce(&dana, request);
    for (id, folder) in [
        ("ctr-beside", &beside_shared),
        ("ctr-beside-signed", &beside_signed),
    ] {
        let ids = [id];
        let refused = here.send_move(&[&moved, folder], people, needs_keys_for(&ids));
        assert_eq!((refused.writes.len(), refused.reads.len()), (1, 0), "{id}");
        let refusal = format!("{:?}", refused.result.unwrap_err());
        assert!(refusal.contains("does not sit below"), "{id}: {refusal}");
        here.assert_knows_nothing_of(dana.user_id, id);
    }
}
