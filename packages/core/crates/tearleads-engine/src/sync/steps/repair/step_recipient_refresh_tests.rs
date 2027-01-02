//! A removed member keeps the group key from before the removal, and a removed
//! device the user key. No key is wrapped for either once this device has seen
//! the newer state, wherever it saw it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_group_commit_fixtures::{CAROL, ORG, SIGNED_AT, TEAM, request_of};
use crate::admin::tests::admin_invented_identity_fixtures::opens_policy_key;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    assert_refused, folder_in, opened_with, rekeyed,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerShareRecipient, Ports, SyncLanePorts, rebase_container_writer_projection,
    share_container,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Repaired, Team, cited_version, cites_an_older_group, grant,
    policy_answer, remove, repair, repair_document_while, repair_while, stop,
};
use crate::sync::transport::verified_read::{VerifiedReadProgress, VerifiedReadStep};
use crate::sync::trust::recipient_checkpoints::Recipient;

/// Whether Bob can open the group key that `commit` signs.
fn bob_gets_the_key_of(commit: &Value, bob: &UserActor) -> bool {
    opens_policy_key(&bob.kem_sk, &commit["groupPolicy"])
}

#[test]
fn a_group_changes_only_from_the_newest_state_that_the_lane_has_read() {
    let mut team = Team::new();
    let bob = team.here.bob.actor();
    // Planned before this device hears of the removal, the rotation that takes
    // Carol out gives Bob the group's new key.
    let unaware = team.here.author("remove-carol", TEAM, &remove(CAROL));
    assert!(bob_gets_the_key_of(request_of(&unaware.unwrap()), &bob));

    team.read_folder_shared_with(AFTER, "ctr-after").unwrap();
    assert_eq!(team.verified_version(), Some(4));
    for (step, change) in [("remove-carol", remove(CAROL)), ("grant", grant())] {
        let refused = team.here.author(step, TEAM, &change).map(drop);
        // Warmup persisted the newer verified organization and group policies,
        // so authoring against the pre-warmup organization head is refused as stale.
        assert!(
            matches!(&refused, Err(SyncError::Protocol(msg)) if msg.contains("stale")),
            "{step}: {refused:?}"
        );
    }

    // Even when only the group checkpoint advanced (without replacing cached bundles),
    // authoring against the older cached group still fails closed with RecipientBehind.
    let mut team_cp_only = Team::new();
    let team_v4 = &team_cp_only.states[AFTER];
    let _ = advance_principal_policy_checkpoint(
        &mut team_cp_only.here.storage,
        "group",
        TEAM,
        ORG,
        i64::try_from(team_v4.version).unwrap(),
        &team_v4.state_hash,
        SIGNED_AT,
    )
    .unwrap();
    for (step, change) in [("remove-carol", remove(CAROL)), ("grant", grant())] {
        let refused = team_cp_only.here.author(step, TEAM, &change).map(drop);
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
            &endless.result, Err(SyncError::HttpStatus(http)) if http.status == 409),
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

/// While the lane reads the group, or the folder below, another one reads the
/// folder. Someone may have been removed from it, so the new key is for the folder
/// as it is now.
#[test]
fn a_folder_that_changed_before_its_rekey_was_sent_is_read_again() {
    for below_asked in [false, true] {
        rekey_of_a_folder_that_changes(below_asked);
    }
}

fn rekey_of_a_folder_that_changes(below_asked: bool) {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team");
    let older = folder.needs_key;
    let group = ContainerShareRecipient::Group {
        policy: &team.states[AFTER],
        access_level: "read",
    };
    let rng = &mut SplitMixRng(8);
    let (newer, _) = share_container_to(rng, &older, &team.alice, &group, SIGNED_AT);
    let below = folder_in(
        &mut SplitMixRng(9),
        &folder.current,
        "ctr-below",
        &team.alice,
    );
    let below = rebase_container_writer_projection(&below, &older).unwrap();
    if !below_asked {
        team.read_history_on_the_page();
    }

    let (document, (_, changed_document)) = (team.document_in(&older), team.document_in(&newer));
    let groups = &team.served[AFTER];
    let changed = Cell::new(false);
    let reads = |request: &HttpRequest| {
        if changed.get() && request.url.ends_with("/query") {
            return Some(if request.url.contains("/documents/") {
                encode_document_query_response(&changed_document)
            } else {
                encode_container_query_response(&[&newer])
            });
        }
        let read = policy_answer(groups, request);
        read.or_else(|| asks_below(request).then(|| encode_container_query_response(&[&below])))
            .inspect(|_| changed.set(true))
    };
    let answer = |body: &Value| {
        if below_asked && !changed.get() {
            needs_a_key_below(body)
        } else {
            stop(body)
        }
    };
    let signers = team.lane.signer_public_keys().clone();
    let author = &team.alice.author;
    let meanwhile = |storage: &mut NativeSqliteConnection, _: &mut DefaultSyncLaneExecutor| {
        if changed.get() {
            let none = StringMap::new();
            accept_container_projection(
                storage,
                crate::sync::ServedProjectionRef::from_wire(&newer),
                author,
                &signers,
                &none,
                SIGNED_AT,
            )
            .unwrap();
        }
    };
    let storage = &mut team.here.storage;
    let lane = &mut team.lane;
    let repaired = repair_document_while(lane, storage, document, &older, reads, answer, meanwhile);
    let writes = repaired.writes.as_slice();
    let counts = (writes.len(), usize::from(below_asked) + 1);
    assert_eq!(counts.0, counts.1, "{:?}", repaired.result);
    let write = writes.last().unwrap();
    let follows = &write.body.as_ref().unwrap()["event"]["previousManifestHash"];
    let [.., leaf] = newer["path"].as_array().unwrap().as_slice() else {
        panic!("the folder has a path");
    };
    assert_eq!(follows, &leaf["manifestHash"]);
}

pub(in crate::sync) fn asks_below(request: &HttpRequest) -> bool {
    asks_for("ctr-below", request)
}

pub(in crate::sync) fn asks_for(folder: &str, request: &HttpRequest) -> bool {
    let body = String::from_utf8_lossy(&request.body);
    request.url.ends_with("/query") && body.contains(&format!(r#"["{folder}"]"#))
}

/// The server wants a new key of the folder below in the same request.
pub(in crate::sync) fn needs_a_key_below(body: &Value) -> HttpResponse {
    needs_a_key_for("ctr-below", body)
}

pub(in crate::sync) fn needs_a_key_for(folder: &str, body: &Value) -> HttpResponse {
    match body["containerRekeys"].as_array() {
        Some(carried) if !carried.is_empty() => stop(body),
        _ => json_resp(
            409,
            &json!({
                "error": "descendants", "code": "container_descendant_rekeys_required",
                "requiredContainerIds": [folder],
            }),
        ),
    }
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
        if asks_below(request) {
            return Some(encode_container_query_response(&[&below]));
        }
        policy_answer(groups, request)
    };
    let repaired = repair(
        &mut team.lane,
        &mut team.here.storage,
        &above,
        reads,
        needs_a_key_below,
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

/// The group may open the folder above. The lane hears that Bob was removed from
/// it while the server is asked for the folder below. If the group may open that
/// one too, it is read for it, and no request in between is needed.
#[test]
fn a_rekey_is_planned_again_once_the_folders_below_are_read() {
    for (group_below, cited) in [(false, vec![3, 4, 4]), (true, vec![3, 4])] {
        let (team, writes) = rekey_while_a_member_is_removed(group_below);
        assert_eq!(team.opened_by_bob(&writes[1..]), 0);
        assert_eq!(Repaired::new(writes, Ok(())).cited(), cited);
    }
}

fn rekey_while_a_member_is_removed(group_below: bool) -> (Team, Vec<RecordedRequest>) {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team");
    let above = folder.needs_key;
    let mut below = folder_in(
        &mut SplitMixRng(9),
        &folder.current,
        "ctr-below",
        &team.alice,
    );
    if group_below {
        let group = ContainerShareRecipient::Group {
            policy: &team.states[BEFORE],
            access_level: "read",
        };
        let rng = &mut SplitMixRng(8);
        (below, _) = share_container_to(rng, &below, &team.alice, &group, SIGNED_AT);
    }
    let below = rebase_container_writer_projection(&below, &above).unwrap();

    let groups = &team.served[AFTER];
    let asked = Cell::new(false);
    let reads = |request: &HttpRequest| {
        if asks_below(request) {
            asked.set(true);
            return Some(encode_container_query_response(&[&below]));
        }
        policy_answer(groups, request)
    };
    let meanwhile = |storage: &mut NativeSqliteConnection, _: &mut DefaultSyncLaneExecutor| {
        if asked.get() {
            let newer = &team.states[AFTER].state_hash;
            advance_principal_policy_checkpoint(storage, "group", TEAM, ORG, 4, newer, SIGNED_AT)
                .unwrap();
        }
    };
    let storage = &mut team.here.storage;
    let repaired = repair_while(
        &mut team.lane,
        storage,
        &above,
        reads,
        needs_a_key_below,
        meanwhile,
    );
    (team, repaired.writes)
}

/// The caller names the group it shares with by the state that it has.
#[test]
fn sharing_again_with_a_group_reads_the_state_it_has_now() {
    let mut team = Team::new();
    let folder = team.folder_shared_with(BEFORE, "ctr-team").current;
    let renewed = team.renewed(&folder);
    team.read_history_on_the_page();
    let groups = &team.served[AFTER];
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.ends_with("/query") {
            return encode_container_query_response(&[&renewed]);
        }
        policy_answer(groups, request).unwrap_or_else(|| stop(&Value::Null))
    });
    let mut ports: MutationPorts<'_, '_, Ports<_, _, _, _, _>> = MutationPorts {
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
            &mut SyncLanePorts::new(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                ports.held,
            ),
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

    team.read_history_on_the_page();
    let (asked, withheld) = team.read_directory_on_the_page(&[BEFORE; 3]);
    assert_eq!(asked, 3);
    assert_refused("directory", withheld, KeyingVerificationCode::Rollback);

    // The group may have been read while the directory was on its way.
    let (asked, overtaken) = team.read_directory_on_the_page(&[BEFORE, AFTER]);
    assert_eq!((asked, overtaken.is_ok()), (2, true), "{overtaken:?}");
}

/// The lane reads the directory too, to see who may sign for the group.
#[test]
fn the_page_takes_no_older_directory_than_the_lane_has_read() {
    let mut team = Team::new();
    team.read_folder_shared_with(AFTER, "ctr-after").unwrap();
    let (asked, withheld) = team.read_directory_on_the_page(&[BEFORE]);
    assert_eq!(asked, 1);
    assert_refused("directory", withheld, KeyingVerificationCode::Rollback);
    let (_, current) = team.read_directory_on_the_page(&[AFTER]);
    current.unwrap();
}

/// Other operations move the checkpoint of the organization twice, and then that
/// of the group. The server did nothing wrong, so it is asked once more.
#[test]
fn a_directory_read_that_was_overtaken_twice_still_asks_again_for_a_group() {
    let team = Team::new();
    let dir = TempTestDir::new("recipient-restless");
    let mut db = open_chacha_db(&dir, "db", 0x18);
    let older = &team.directories[BEFORE];
    let organization = |version: usize| {
        let state = &older["previousStates"][version - 1]["state"]["stateHash"];
        ("organization", ORG, version, state.as_str().unwrap())
    };
    let group = ("group", TEAM, 4, team.states[AFTER].state_hash.as_str());
    let mut read = team.page_read("organization", ORG);
    let mut step = |storage: &mut NativeSqliteConnection, answer: Option<&Value>| {
        read.step(
            storage,
            "https://api.test",
            SIGNED_AT,
            answer.cloned().map(Ok),
        )
    };
    assert!(step(&mut db, None).is_ok());
    for (kind, id, version, hash) in [organization(1), organization(2), group] {
        let version = i64::try_from(version).unwrap();
        advance_principal_policy_checkpoint(&mut db, kind, id, ORG, version, hash, SIGNED_AT)
            .unwrap();
        let again = step(&mut db, Some(older));
        assert!(
            matches!(again, Ok(VerifiedReadProgress::Get(_))),
            "{kind} {version}: {again:?}"
        );
    }
    let done = step(&mut db, Some(&team.directories[AFTER]));
    assert!(
        matches!(done, Ok(VerifiedReadProgress::Done(_))),
        "{done:?}"
    );
}
