//! The server answers for the identity of everybody whom a folder is shared with, and
//! can make one up, with devices of its own. This device stores it only if it has the
//! devices that the signed folder names, as a stored identity is never replaced.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, StoragePort};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::identity_pins::{
    get_trusted_user_identity_pin, list_user_device_chain_heads,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::tests::admin_group_commit_fixtures::{ORG, Organization, SIGNED_AT};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    assert_refused, folder_in, rekeyed,
};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::mutations::{
    ContainerShareRecipient, UserEncryptionTarget, rebase_container_writer_projection,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    Repaired, repair, repair_while, stop,
};
use crate::sync::steps::repair::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    answer, opened, shared_with, target_of,
};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::trust::held_people_fixtures::{rekeyed_by, two_danas};
use crate::sync::{SyncError, hex_lower};

const ORIGIN: &str = "https://api.tearleads.test";

/// What the server says of `person`, whom this device asks for the first time.
pub(in crate::sync) fn introduce(
    person: &DeviceChainFixture,
    request: &HttpRequest,
) -> Option<HttpResponse> {
    if asks_who(request) {
        let origin = request
            .url
            .split("/auth/user-identity/")
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(ORIGIN);
        let identity = identity(
            origin,
            person.user_id,
            &person.root_sign_pk,
            &person.root_sign_priv,
            &person.root_rec_pk,
        );
        return Some(json_resp(200, &identity));
    }
    answer(person, false, request)
}

/// The identity of `user_id`, as the server sends it.
pub(in crate::sync) fn identity(
    origin: &str,
    user_id: &str,
    signing: &[u8],
    signing_sk: &[u8],
    recovery: &[u8],
) -> Value {
    let pop = crate::test_support::test_signed_root_identity_pop(
        origin, user_id, signing, signing_sk, recovery,
    );
    json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(signing),
        "signingKeyFingerprint": hex_lower(&sha256_bytes(signing)),
        "encapsulationPublicKey": encode_canonical_base64(recovery),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(recovery)),
        "rootIdentityPop": pop,
    })
}

/// Says who `person` is, and that they have no devices.
pub(in crate::sync) fn introduce_signer(
    person: &UserActor,
    request: &HttpRequest,
) -> Option<HttpResponse> {
    let id = &person.author.signer_user_id;
    if request.url.ends_with(&format!("/auth/user-identity/{id}")) {
        let (signing, signing_sk, recovery) = (
            &person.author.signer_public_key,
            &person.author.signer_secret_key,
            &person.target.public_key,
        );
        return Some(json_resp(
            200,
            &identity(ORIGIN, id, signing, signing_sk, recovery),
        ));
    }
    let devices = request.url.contains(&format!("/auth/device-states/{id}"));
    devices.then(|| json_resp(404, &json!({ "error": "User not found" })))
}

fn asks_who(request: &HttpRequest) -> bool {
    request.url.contains("/auth/user-identity/")
}

/// Alice's device, which knows nobody else.
pub(in crate::sync) struct Here {
    pub(in crate::sync) org: Organization,
    pub(in crate::sync) alice: UserActor,
    pub(in crate::sync) lane: DefaultSyncLaneExecutor,
}

impl Here {
    pub(in crate::sync) fn new() -> Self {
        let org = Organization::new();
        let alice = org.alice.actor();
        let mut lane = lane_of(&alice);
        lane.register_user_target(alice.target.clone());
        Self { org, alice, lane }
    }

    pub(in crate::sync) fn repair(
        &mut self,
        folder: &Value,
        reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
        answer: impl FnMut(&Value) -> HttpResponse,
    ) -> Repaired {
        repair(&mut self.lane, &mut self.org.storage, folder, reads, answer)
    }

    /// The fingerprint of the key that is stored as the identity of `user_id`.
    pub(in crate::sync) fn stored_key(&mut self, user_id: &str) -> Option<String> {
        get_effective_user_identity_pin(&mut self.org.storage, ORIGIN, Some(ORG), user_id)
            .unwrap()
            .map(|pin| pin.signing_key_fingerprint)
    }

    pub(in crate::sync) fn assert_knows_nothing_of(&mut self, user_id: &str, case: &str) {
        assert_eq!(self.stored_key(user_id), None, "{case}");
        let heads = list_user_device_chain_heads(&mut self.org.storage).unwrap();
        assert!(heads.iter().all(|(id, _)| id != user_id), "{case}");
        assert!(!self.lane.user_targets().contains_key(user_id), "{case}");
    }

    /// Runs `sql` in the database of this device.
    fn run(&mut self, sql: String) {
        let query = SqlQuery {
            sql,
            bindings: Vec::new(),
        };
        let _ = self.org.storage.exec(&query).unwrap();
    }

    /// Lets no new row into `table` while `work` runs, which has to fail because of that.
    fn without_room_in(
        &mut self,
        table: &str,
        work: impl FnOnce(&mut Self) -> Result<(), SyncError>,
    ) {
        self.run(format!(
            r#"CREATE TRIGGER "full" BEFORE INSERT ON "{table}"
               BEGIN SELECT RAISE(ABORT, 'no room'); END"#
        ));
        let stopped = format!("{:?}", work(self).unwrap_err());
        assert!(stopped.contains("no room"), "{stopped}");
        self.run(r#"DROP TRIGGER "full""#.to_owned());
    }

    /// Code, person and count of each security incident.
    pub(in crate::sync) fn incidents(&mut self) -> Vec<(String, Option<String>, i64)> {
        let found = list_security_incidents(&mut self.org.storage, 10).unwrap();
        found
            .into_iter()
            .map(|entry| (entry.code, entry.object_id, entry.occurrence_count))
            .collect()
    }
}

pub(in crate::sync) fn root_key_of(person: &DeviceChainFixture) -> String {
    hex_lower(&sha256_bytes(&person.root_sign_pk))
}

#[test]
fn an_identity_without_the_devices_that_the_folder_names_is_not_stored() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let folder = shared_with(&dana, &here.alice).needs_key;

    for count in 1..=2 {
        let refused = here.repair(&folder, |request| introduce(&invented, request), stop);
        here.assert_knows_nothing_of(dana.user_id, "invented");
        assert_eq!((refused.reads.len(), refused.writes.len()), (2, 0));
        let expected = KeyingVerificationCode::HashMismatch;
        assert_refused("invented", refused.result, expected);
        // The next try adds no second entry.
        let entry = (
            expected.as_str().to_owned(),
            Some(dana.user_id.to_owned()),
            count,
        );
        assert_eq!(here.incidents(), [entry]);
    }

    let honest = here.repair(&folder, |request| introduce(&dana, request), stop);
    assert_eq!(
        (honest.reads.len(), honest.writes.len()),
        (2, 1),
        "{:?}",
        honest.result
    );
    assert_eq!(opened(&honest.writes, &dana.ep1_secret), 1);
    assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
}

/// Nothing is stored between the two reads, and the next pass starts from the beginning.
#[test]
fn an_identity_is_not_stored_without_its_devices() {
    let dana = build_device_chain_fixture();
    let head = json!({ "userId": dana.user_id, "version": 1, "stateHash": dana.hash2 });
    let answers = [
        ("no answer", 503, json!({ "error": "try later" }), false),
        ("not allowed", 403, json!({ "error": "not now" }), false),
        (
            "no devices",
            404,
            json!({ "error": "User not found" }),
            true,
        ),
        (
            "an empty list",
            200,
            json!({ "head": null, "links": [] }),
            true,
        ),
        (
            "another head",
            200,
            json!({ "head": head, "links": [dana.link1] }),
            false,
        ),
    ];
    for (case, status, body, expects_incident) in answers {
        let mut here = Here::new();
        let folder = shared_with(&dana, &here.alice).needs_key;
        let cut_short = |request: &HttpRequest| {
            if request.url.contains("/auth/device-states/") {
                return Some(json_resp(status, &body));
            }
            introduce(&dana, request)
        };
        let stopped = here.repair(&folder, cut_short, stop);
        assert_eq!(
            (stopped.reads.len(), stopped.writes.len()),
            (2, 0),
            "{case}"
        );
        let error = stopped.result.unwrap_err();
        if expects_incident {
            assert!(
                matches!(
                    error,
                    SyncError::Keying(ref refusal)
                        if refusal.kind
                            == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
                            && refusal.devices_of.as_deref().map(String::as_str)
                                == Some(dana.user_id)
                ),
                "{case}: {error:?}"
            );
            assert_eq!(
                here.incidents(),
                vec![("hash_mismatch".to_owned(), Some(dana.user_id.to_owned()), 1)],
                "{case}"
            );
        } else {
            assert!(!matches!(error, SyncError::Keying(_)), "{case}: {error:?}");
            assert_eq!(here.incidents(), [], "{case}");
        }
        here.assert_knows_nothing_of(dana.user_id, case);

        let next = here.repair(&folder, |request| introduce(&dana, request), stop);
        assert_eq!((next.reads.len(), next.writes.len()), (2, 1), "{case}");
        assert_eq!(
            here.stored_key(dana.user_id),
            Some(root_key_of(&dana)),
            "{case}"
        );
    }
}

/// An identity that stayed without its devices would never be replaced.
#[test]
fn an_identity_whose_devices_cannot_be_stored_is_not_stored() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let folder = shared_with(&dana, &here.alice).needs_key;
    here.without_room_in("user_device_chain_checkpoints", |here| {
        let stopped = here.repair(&folder, |request| introduce(&dana, request), stop);
        assert_eq!((stopped.reads.len(), stopped.writes.len()), (2, 0));
        stopped.result
    });
    here.assert_knows_nothing_of(dana.user_id, "no room");
    assert_eq!(here.incidents(), []);

    let next = here.repair(&folder, |request| introduce(&dana, request), stop);
    assert_eq!((next.reads.len(), next.writes.len()), (2, 1));
    assert_eq!(opened(&next.writes, &dana.ep1_secret), 1);
    assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
}

/// Dana gave Alice's folder a new key, and Alice's device does not know her.
#[test]
fn a_folder_whose_signer_cannot_be_stored_is_not_accepted() {
    let [dana, _] = two_danas(ORG);
    let mut here = Here::new();
    let folder = here.folder_shared_with(&dana.actor);
    let folder = rekeyed_by(&dana.actor, &folder, [&here.alice, &dana.actor]);
    let accepted = |here: &mut Here| {
        get_access_manifest_checkpoint(&mut here.org.storage, "container", ORG, "ctr-folder")
            .unwrap()
            .is_some()
    };

    let says = |request: &HttpRequest| dana.introduce(request);
    here.without_room_in("organization_observed_identity_pins", |here| {
        here.read(&folder, says)
    });
    here.assert_knows_nothing_of(dana.id(), "no room");
    assert!(!accepted(&mut here));

    here.read(&folder, says).unwrap();
    assert!(here.stored_key(dana.id()).is_some());
    assert!(accepted(&mut here));
}

/// The app stores Dana's identity between the two reads of the sync.
#[test]
fn an_identity_that_is_stored_meanwhile_stays() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    for (served, writes) in [(&dana, 1), (&invented, 0)] {
        let mut here = Here::new();
        let folder = shared_with(&dana, &here.alice).needs_key;
        let asked = Cell::new(false);
        let reads = |request: &HttpRequest| {
            asked.set(asked.get() || asks_who(request));
            introduce(served, request)
        };
        let Here { org, lane, .. } = &mut here;
        let storage = &mut org.storage;
        let done = repair_while(lane, storage, &folder, reads, stop, |db, _| {
            if asked.get() {
                pin_fixture_root_identity(db, &dana);
            }
        });
        assert_eq!(
            (done.reads.len(), done.writes.len()),
            (3, writes),
            "{:?}",
            done.result
        );
        assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
    }
}

/// A folder that needs a new key, and one below it that Dana may open.
pub(in crate::sync) fn above_and_below(
    dana: &DeviceChainFixture,
    alice: &UserActor,
) -> (Value, Value) {
    above_and_below_of(&target_of(dana), alice)
}

/// A folder that needs a new key, and one below it that is shared with `target`.
pub(in crate::sync) fn above_and_below_of(
    target: &UserEncryptionTarget,
    alice: &UserActor,
) -> (Value, Value) {
    let (above, below) = above_and_below_before(target, alice);
    let below = rebase_container_writer_projection(&below, &above).unwrap();
    (above, below)
}

/// The same, with the one below as it was before the other needed a new key.
pub(in crate::sync) fn above_and_below_before(
    target: &UserEncryptionTarget,
    alice: &UserActor,
) -> (Value, Value) {
    let rng = &mut SplitMixRng(6);
    let root = make_root_plan(&mut TestRng(5), ORG, "ctr-root", alice).writer_projection;
    let above = folder_in(rng, &root, "ctr-above", alice);
    let below = folder_in(rng, &above, "ctr-below", alice);
    let recipient = ContainerShareRecipient::User {
        target,
        access_level: "write",
    };
    let (below, _) = share_container_to(rng, &below, alice, &recipient, SIGNED_AT);
    let above = rebase_container_writer_projection(&above, &rekeyed(&root, alice)).unwrap();
    (above, below)
}

/// The server asks for a key of the folder below, which is the one that Dana may open.
#[test]
fn a_folder_below_is_verified_before_anyone_is_read_for_it() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    let mut here = Here::new();
    let (above, below) = above_and_below(&dana, &here.alice);
    // Nobody signed this one. It names the devices that the server made up.
    let mut forged = below.clone();
    let path = forged["path"].as_array_mut().unwrap();
    let head = &mut path.last_mut().unwrap()["state"]["referencedUserDeviceHeads"][0];
    assert_eq!(head["userDeviceStateHash"], json!(dana.hash1));
    head["userDeviceStateHash"] = json!(invented.hash1);

    for (case, folder, person, reads, writes) in [
        ("forged", &forged, &invented, 0, 1),
        ("invented", &below, &invented, 2, 1),
        ("honest", &below, &dana, 2, 2),
    ] {
        let answer = |request: &HttpRequest| {
            if asks_below(request) {
                return Some(encode_container_query_response(&[folder]));
            }
            introduce(person, request)
        };
        let done = here.repair(&above, answer, needs_a_key_below);
        assert_eq!(
            (done.reads.len(), done.writes.len()),
            (reads, writes),
            "{case}: {:?}",
            done.result
        );
        if case == "honest" {
            assert_eq!(opened(&done.writes[1..], &dana.ep1_secret), 1);
            assert_eq!(here.stored_key(dana.user_id), Some(root_key_of(&dana)));
        } else {
            assert!(matches!(done.result, Err(SyncError::Keying(_))), "{case}");
            here.assert_knows_nothing_of(dana.user_id, case);
        }
    }
}

#[path = "cross_org_identity_tests.rs"]
mod cross_org_identity;
#[path = "cross_org_warmup_race_tests.rs"]
mod cross_org_warmup_race;
#[path = "restored_identity_tests.rs"]
mod restored;
