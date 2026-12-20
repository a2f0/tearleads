//! Queued work is sent again if the server refused it over a group that another
//! device has changed, and then cites the group as it is now.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::editing::{CreateChildContainerInput, create_child_container, move_container};
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan,
};
use crate::test_support::{FixedClock, TestRng, seed_container};

use super::SyncError;
use super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::http::SyncHttpClient;
use super::mutations::{replay_container_create_intent, replay_container_move_intent};
use super::projections_wire::HeldProjectionCitations;
use super::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Repaired, Team, cited_version, cites_an_older_group, policy_answer, stop,
};

type Client<'c> = SyncHttpClient<'c, dyn HttpPort + 'c, FixedClock>;
type Held = HeldProjectionCitations;

/// Runs `work` against a server whose group no longer has Bob in it, and which has
/// `folder` in this state.
fn sent_by(
    team: &mut Team,
    folder: &Value,
    work: impl FnOnce(&mut Team, &mut Client<'_>, &mut SplitMixRng, &mut Held) -> Result<(), SyncError>,
) -> Repaired {
    let newer = team.states[AFTER].clone();
    let groups = team.served[AFTER].clone();
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if let Some(policy) = policy_answer(&groups, request) {
            return policy;
        }
        if request
            .url
            .ends_with("/containers/writer-projections/query")
        {
            return encode_container_query_response(&[folder]);
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        if cited_version(&body) == Some(newer.version) {
            stop(&body)
        } else {
            cites_an_older_group(&newer)
        }
    });
    let port: &mut dyn HttpPort = &mut http;
    let mut client = authed_mock_client(port, &CLOCK);
    let result = work(
        team,
        &mut client,
        &mut SplitMixRng(0xF0DE),
        &mut Held::default(),
    );
    drop(client);
    Repaired::new(http.requests, result)
}

fn queued(
    storage: &mut NativeSqliteConnection,
    lane: LocalIntentLane,
    id: &str,
) -> LocalIntentRecord {
    get_local_intent(storage, lane, id).unwrap().unwrap()
}

/// Shares a folder with the group and makes another one, which the lane both has.
/// Returns the shared one as it is once it needs a new key.
fn folders(team: &mut Team) -> Value {
    let shared = team.folder_shared_with(BEFORE, "ctr-team");
    let root = make_root_plan(&mut TestRng(8), ORG, "ctr-root", &team.alice).writer_projection;
    let mine = folder_in(&mut TestRng(9), &root, "ctr-mine", &team.alice);
    seed_container(&mut team.here.storage, "ctr-root", ORG, None, true);
    for (id, folder) in [("ctr-team", shared.current), ("ctr-mine", mine)] {
        seed_container(&mut team.here.storage, id, ORG, Some("ctr-root"), false);
        team.lane
            .prime_verified_container_projection(id.to_owned(), folder);
    }
    shared.needs_key
}

fn create(
    team: &mut Team,
    client: &mut Client<'_>,
    rng: &mut SplitMixRng,
    held: &mut Held,
) -> Result<(), SyncError> {
    let storage = &mut team.here.storage;
    let input = CreateChildContainerInput {
        parent_id: "ctr-team",
        organization_id: None,
        name: "New",
        icon: None,
        system_slot: None,
        container_id: Some("ctr-new"),
        defer_remote_sync: false,
        await_parent_listing: false,
        runtime_seed: "seed",
        user_id: None,
        now_iso: SIGNED_AT,
    };
    let _ = create_child_container(storage, rng, &input).unwrap();
    let intent = queued(storage, LocalIntentLane::ContainerCreate, "ctr-new");
    let (lane, crypto) = (&mut team.lane, &PureRustBulkCrypto);
    replay_container_create_intent(
        lane, storage, client, crypto, rng, held, &intent, false, SIGNED_AT,
    )
    .map(drop)
}

fn move_into(
    team: &mut Team,
    client: &mut Client<'_>,
    rng: &mut SplitMixRng,
    held: &mut Held,
) -> Result<(), SyncError> {
    let storage = &mut team.here.storage;
    let _ = move_container(storage, rng, "ctr-mine", "ctr-team", SIGNED_AT).unwrap();
    replay_move(team, "ctr-mine", client, rng, held)
}

fn replay_move(
    team: &mut Team,
    id: &str,
    client: &mut Client<'_>,
    rng: &mut SplitMixRng,
    held: &mut Held,
) -> Result<(), SyncError> {
    let (lane, storage, crypto) = (&mut team.lane, &mut team.here.storage, &PureRustBulkCrypto);
    let intent = queued(storage, LocalIntentLane::ContainerMove, id);
    replay_container_move_intent(lane, storage, client, crypto, rng, held, &intent, SIGNED_AT)
        .map(drop)
}

/// Links a document that is in a folder which needs a new key first.
fn link(
    team: &mut Team,
    client: &mut Client<'_>,
    rng: &mut SplitMixRng,
    held: &mut Held,
) -> Result<(), SyncError> {
    let (id, op) = ("doc-1", DocumentLinkSetOp::Link);
    let (lane, storage, crypto) = (&mut team.lane, &mut team.here.storage, &PureRustBulkCrypto);
    mutate_document_link_set(
        lane, storage, client, crypto, rng, held, id, "ctr-mine", op, SIGNED_AT,
    )
    .map(drop)
}

#[test]
fn queued_work_cites_the_group_as_it_is_now() {
    type Work =
        fn(&mut Team, &mut Client<'_>, &mut SplitMixRng, &mut Held) -> Result<(), SyncError>;
    let all: [(&str, Work); 3] = [("create", create), ("move", move_into), ("link", link)];
    for (name, work) in all {
        let mut team = Team::new();
        let needs_key = folders(&mut team);
        let document = json!({
            "documentId": "doc-1",
            "organizationId": ORG,
            "documentManifest": {
                "state": { "documentId": "doc-1", "organizationId": ORG, "epoch": 1 } },
            "authorizingContainerPaths": [&needs_key],
        });
        team.lane
            .prime_verified_doc_projection("doc-1".to_owned(), document);
        let sent = sent_by(&mut team, &needs_key, work);
        assert_eq!(sent.cited(), [3, 4], "{name}: {:?}", sent.result);
        assert_eq!(sent.group_reads(), 1, "{name}: {:?}", sent.result);
    }
}

/// The queue holds the ids of the two folders and no key. A move that has waited
/// since before a removal is authored when it is sent, for whoever is left.
#[test]
fn a_move_queued_before_a_removal_gives_the_removed_member_no_key() {
    for (hears_of_it, cited, opened) in [(false, vec![3, 4], 1), (true, vec![4], 0)] {
        let mut team = Team::new();
        let needs_key = folders(&mut team);
        let (storage, rng) = (&mut team.here.storage, &mut TestRng(5));
        let _ = move_container(storage, rng, "ctr-team", "ctr-mine", SIGNED_AT).unwrap();
        if hears_of_it {
            team.read_history_on_the_page();
        }
        let sent = sent_by(&mut team, &needs_key, |team, client, rng, held| {
            replay_move(team, "ctr-team", client, rng, held)
        });
        assert_eq!(sent.cited(), cited, "{:?}", sent.result);
        assert_eq!(team.opened_by_bob(&sent.writes), opened);
    }
}
