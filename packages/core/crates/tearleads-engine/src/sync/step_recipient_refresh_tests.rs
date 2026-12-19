//! A removed member keeps the group key from before the removal, and a removed
//! device the user key. No key is wrapped for either once this device has seen
//! the newer state, wherever it saw it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_mutations::{
    PrincipalGrantEntry, PrincipalMemberEnvelope, unwrap_principal_secret_with_key,
};
use crate::admin_group_commit_fixtures::{CAROL, CONTAINER, ORG, SIGNED_AT, TEAM, request_of};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{encode_container_query_response, share_container_to};
use crate::sync_container_stale_projection_helpers::{
    assert_refused, folder_in, opened_with, rekeyed,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::SyncError;
use super::mutations::{
    ContainerShareRecipient, rebase_container_writer_projection, share_container,
};
use super::projections_wire::HeldProjectionCitations;
use super::recipient_checkpoints::Recipient;
use super::step_projection_checkpoints::accept_container_projection;
use super::step_recipient_refresh::MutationPorts;
use super::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Repaired, Team, cited_version, cites_an_older_group, policy_answer,
    remove, repair, repair_while, stop,
};

/// Whether Bob can open the group key that `commit` signs.
fn bob_gets_the_key_of(commit: &Value, bob: &UserActor) -> bool {
    let policy = &commit["groupPolicy"];
    let envelopes: Vec<_> = policy["memberEnvelopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|envelope| {
            let text = |name: &str| envelope[name].as_str().unwrap().to_owned();
            PrincipalMemberEnvelope {
                user_id: text("userId"),
                user_device_state_hash: text("userDeviceStateHash"),
                user_key_epoch: envelope["userKeyEpoch"].as_u64().unwrap(),
                member_key_fingerprint: text("memberKeyFingerprint"),
                kem_cipher_text: text("kemCipherText"),
                wrapped_key: text("wrappedKey"),
            }
        })
        .collect();
    let key = policy["state"]["encapsulationPublicKey"].as_str().unwrap();
    unwrap_principal_secret_with_key(&envelopes, &bob.kem_sk, key).is_ok()
}

#[test]
fn a_group_changes_only_from_the_newest_state_that_the_lane_has_read() {
    let grant = GroupCommitChange::SetGrant(PrincipalGrantEntry {
        container_id: CONTAINER.to_owned(),
        access_level: "write".to_owned(),
    });
    let mut team = Team::new();
    let bob = team.here.bob.actor();
    // Planned before this device hears of the removal, the rotation that takes
    // Carol out gives Bob the group's new key.
    let unaware = team.here.author("remove-carol", TEAM, &remove(CAROL));
    assert!(bob_gets_the_key_of(request_of(&unaware.unwrap()), &bob));

    team.read_folder_shared_with(AFTER, "ctr-after").unwrap();
    assert_eq!(team.verified_version(), Some(4));
    for (step, change) in [("remove-carol", remove(CAROL)), ("grant", grant)] {
        let refused = team.here.author(step, TEAM, &change).map(drop);
        assert!(
            matches!(&refused, Err(SyncError::RecipientBehind(Recipient::Group(id))) if id == TEAM),
            "{step}: {refused:?}"
        );
    }
}

/// The lane holds the group with Bob in it while the page reads a newer state.
#[test]
fn a_rekey_reads_a_group_again_that_the_page_has_read_further() {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team").needs_key;
    let unaware = team.repair(&folder, BEFORE, stop);
    assert_eq!((unaware.group_reads(), unaware.cited()), (0, vec![3]));
    assert_eq!(team.opened_by_bob(&unaware.writes), 1);

    team.read_history_on_the_page();
    let aware = team.repair(&folder, AFTER, stop);
    assert_eq!(
        (aware.group_reads(), aware.cited()),
        (1, vec![4]),
        "{:?}",
        aware.result
    );
    assert_eq!(team.opened_by_bob(&aware.writes), 0);

    let again = team.repair(&folder, AFTER, stop);
    assert_eq!((again.group_reads(), again.cited()), (0, vec![4]));
}

/// A server that goes on serving the older state is reported, and gets no key.
#[test]
fn a_server_that_withholds_the_newer_group_gets_no_key() {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team").needs_key;
    team.read_history_on_the_page();
    let withheld = team.repair(&folder, BEFORE, stop);
    assert_eq!((withheld.group_reads(), withheld.writes.len()), (1, 0));
    assert_refused("group", withheld.result, KeyingVerificationCode::Rollback);
}

/// Nothing this device has read says that the group changed. The server does.
#[test]
fn a_rekey_that_the_server_refuses_over_a_group_cites_its_newer_state() {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team").needs_key;
    let newer = team.states[AFTER].clone();
    let refuse = |body: &Value| {
        if cited_version(body) == Some(newer.version) {
            stop(body)
        } else {
            cites_an_older_group(&newer)
        }
    };
    let repaired = team.repair(&folder, AFTER, refuse);
    assert_eq!(repaired.group_reads(), 1);
    assert_eq!(repaired.cited(), [3, 4], "{:?}", repaired.result);
    assert_eq!(team.opened_by_bob(&repaired.writes[1..]), 0);
}

/// A server could name a newer state each time, or one that it never serves.
#[test]
fn a_group_is_read_again_a_few_times_at_most() {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team").needs_key;
    let newer = team.states[AFTER].clone();
    let endless = team.repair(&folder, AFTER, |_| cites_an_older_group(&newer));
    assert!(endless.group_reads() <= 2, "{}", endless.group_reads());
    assert_eq!(endless.cited(), [3, 4, 4]);
    assert!(
        matches!(
            &endless.result,
            Err(SyncError::HttpStatus { status: 409, .. })
        ),
        "{:?}",
        endless.result
    );

    let mut team = Team::new();
    let withheld = team.repair(&folder, BEFORE, |_| cites_an_older_group(&newer));
    assert_eq!((withheld.group_reads(), withheld.cited()), (1, vec![3]));
    assert_refused(
        "group",
        withheld.result,
        KeyingVerificationCode::HashMismatch,
    );
}

/// While the lane reads the group, another one reads the folder. Someone may have
/// been removed from it, so the new key is for the folder as it is now.
#[test]
fn a_folder_that_changed_while_its_group_was_read_is_read_again() {
    let mut team = Team::new();
    let older = team.folder_shared_with(BEFORE, "ctr-team").needs_key;
    let group = ContainerShareRecipient::Group {
        policy: &team.states[AFTER],
        access_level: "read",
    };
    let rng = &mut SplitMixRng(8);
    let (newer, _) = share_container_to(rng, &older, &team.alice, &group, SIGNED_AT);
    team.read_history_on_the_page();

    let groups = &team.served[AFTER];
    let changed = Cell::new(false);
    let reads = |request: &HttpRequest| {
        if changed.get() && request.url.ends_with("/query") {
            return Some(encode_container_query_response(&[&newer]));
        }
        policy_answer(groups, request).inspect(|_| changed.set(true))
    };
    let signers = team.lane.signer_public_keys().clone();
    let meanwhile = |storage: &mut NativeSqliteConnection| {
        if changed.get() {
            let none = StringMap::new();
            accept_container_projection(storage, &newer, &signers, &none, SIGNED_AT).unwrap();
        }
    };
    let storage = &mut team.here.storage;
    let repaired = repair_while(&mut team.lane, storage, &older, reads, stop, meanwhile);
    let [write] = repaired.writes.as_slice() else {
        panic!("{} writes: {:?}", repaired.writes.len(), repaired.result);
    };
    let follows = &write.body.as_ref().unwrap()["event"]["previousManifestHash"];
    let [.., leaf] = newer["path"].as_array().unwrap().as_slice() else {
        panic!("the folder has a path");
    };
    assert_eq!(follows, &leaf["manifestHash"]);
}

/// The server asks for a new key of the folder below as well, which is the one
/// that the group may open.
#[test]
fn a_carried_rekey_reads_the_group_of_the_folder_below() {
    let mut team = Team::new();
    let alice = &team.alice;
    let rng = &mut SplitMixRng(6);
    let root = make_root_plan(&mut TestRng(5), ORG, "ctr-root", alice).writer_projection;
    let above = folder_in(rng, &root, "ctr-above", alice);
    let below = folder_in(rng, &above, "ctr-below", alice);
    let recipient = ContainerShareRecipient::Group {
        policy: &team.states[BEFORE],
        access_level: "write",
    };
    let (below, _) = share_container_to(rng, &below, alice, &recipient, SIGNED_AT);
    let above = rebase_container_writer_projection(&above, &rekeyed(&root, alice)).unwrap();
    let below = rebase_container_writer_projection(&below, &above).unwrap();
    team.read_history_on_the_page();

    let groups = &team.served[AFTER];
    let reads = |request: &HttpRequest| {
        let below_asked = String::from_utf8_lossy(&request.body).contains(r#"["ctr-below"]"#);
        if below_asked && request.url.ends_with("/query") {
            return Some(encode_container_query_response(&[&below]));
        }
        policy_answer(groups, request)
    };
    let needs_below = json!({
        "error": "descendants", "code": "container_descendant_rekeys_required",
        "requiredContainerIds": ["ctr-below"],
    });
    let answer = |body: &Value| match body["containerRekeys"].as_array() {
        Some(carried) if !carried.is_empty() => stop(body),
        _ => json_resp(409, &needs_below),
    };
    let repaired = repair(
        &mut team.lane,
        &mut team.here.storage,
        &above,
        reads,
        answer,
    );
    let counts = (repaired.group_reads(), repaired.writes.len());
    assert_eq!(counts, (1, 2), "{:?}", repaired.result);
    let key = (
        team.bobs_group_key.as_slice(),
        team.states[BEFORE].key_fingerprint.as_str(),
    );
    assert_eq!(opened_with(&repaired.writes, &[key]), 0);
    let carried = &repaired.writes[1].body.as_ref().unwrap()["containerRekeys"][0];
    assert_eq!(cited_version(carried), Some(4), "{carried}");
}

/// The caller names the group it shares with by the state that it has.
#[test]
fn sharing_again_with_a_group_reads_the_state_it_has_now() {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team").current;
    team.read_history_on_the_page();
    let groups = &team.served[AFTER];
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        policy_answer(groups, request).unwrap_or_else(|| stop(&Value::Null))
    });
    let mut ports = MutationPorts {
        exec: &mut team.lane,
        storage: &mut team.here.storage,
        client: &mut authed_mock_client(&mut http, &CLOCK),
        crypto: &PureRustBulkCrypto,
        rng: &mut SplitMixRng(0xF0DE),
        held: &mut HeldProjectionCitations::default(),
    };
    let result = ports.retry_with_current(SIGNED_AT, |ports| {
        let ctx = ports.exec.mutation_context(SIGNED_AT);
        let recipient = ContainerShareRecipient::Group {
            policy: ctx.group_policies.get(TEAM).unwrap(),
            access_level: "admin",
        };
        share_container(
            ports.storage,
            ports.client,
            ports.crypto,
            ports.rng,
            ports.held,
            "ctr-team",
            folder.clone(),
            &recipient,
            None,
            &ctx,
            &mut StringMap::new(),
        )
    });
    let shared = Repaired::new(http.requests, result.map(drop));

    assert_eq!(
        (shared.group_reads(), shared.cited()),
        (1, vec![4]),
        "{:?}",
        shared.result
    );
    assert_eq!(team.opened_by_bob(&shared.writes), 0);
}

/// Both rotations of an organization's keys start from its directory.
#[test]
fn a_directory_may_not_name_a_group_older_than_the_one_verified() {
    let mut team = Team::new();
    let (asked, unaware) = team.read_directory_on_the_page(&[BEFORE]);
    assert_eq!((asked, unaware.is_ok()), (1, true), "{unaware:?}");

    team.read_folder_shared_with(AFTER, "ctr-after").unwrap();
    let (asked, withheld) = team.read_directory_on_the_page(&[BEFORE; 3]);
    assert_eq!(asked, 3);
    assert_refused("directory", withheld, KeyingVerificationCode::Rollback);

    // The lane may have read the group while the directory was on its way.
    let (asked, overtaken) = team.read_directory_on_the_page(&[BEFORE, AFTER]);
    assert_eq!((asked, overtaken.is_ok()), (2, true), "{overtaken:?}");
}
