//! Queued work is sent again if the server refused it over a group that another
//! device has changed, and then cites the group as it is now.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::Value;
use tearleads_client::ports::{
    HttpPort, HttpRequest, PortError, SqlQuery, SqlQueryResult, StoragePort,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::editing::{CreateChildContainerInput, create_child_container, move_container};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    assert_refused, folder_in, rekeyed,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan, signer_keys_for,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity,
};
use crate::test_support::{FixedClock, TestRng, seed_container};

use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::mutations::{
    ContainerShareRecipient, rebase_container_writer_projection, replay_container_create_intent,
    replay_container_move_intent,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Repaired, Team, cited_version, cites_an_older_group, policy_answer, stop,
};
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::introduce;
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    opened, read_on_the_page, target_of,
};
use crate::sync::transport::http::SyncHttpClient;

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
    let (_, document) = team.document_in(folder);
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
        if request.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(&document);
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
    seed_container(&mut team.here.storage, "ctr-team-parent", ORG, None, true);
    for (id, parent, folder) in [
        ("ctr-team", Some("ctr-team-parent"), shared.current),
        ("ctr-mine", Some("ctr-root"), mine),
    ] {
        seed_container(&mut team.here.storage, id, ORG, parent, false);
        team.lane
            .prime_verified_container_projection(id.to_owned(), folder);
    }
    shared.needs_key
}

/// Queues a new folder in `ctr-team`.
fn queue_a_folder(
    storage: &mut NativeSqliteConnection,
    rng: &mut SplitMixRng,
) -> LocalIntentRecord {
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
    queued(storage, LocalIntentLane::ContainerCreate, "ctr-new")
}

fn create(
    team: &mut Team,
    client: &mut Client<'_>,
    rng: &mut SplitMixRng,
    held: &mut Held,
) -> Result<(), SyncError> {
    let storage = &mut team.here.storage;
    let intent = queue_a_folder(storage, rng);
    let mut ports = crate::sync::MutationPorts::new(
        &mut team.lane,
        storage,
        client,
        &PureRustBulkCrypto,
        rng,
        held,
    );
    replay_container_create_intent(&mut ports, &intent, false, SIGNED_AT).map(drop)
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
    let storage = &mut team.here.storage;
    let intent = queued(storage, LocalIntentLane::ContainerMove, id);
    let mut ports = crate::sync::MutationPorts::new(
        &mut team.lane,
        storage,
        client,
        &PureRustBulkCrypto,
        rng,
        held,
    );
    replay_container_move_intent(&mut ports, &intent, SIGNED_AT).map(drop)
}

/// Links a document that is in a folder which needs a new key first.
fn link(
    team: &mut Team,
    client: &mut Client<'_>,
    rng: &mut SplitMixRng,
    held: &mut Held,
) -> Result<(), SyncError> {
    let mut ports = crate::sync::MutationPorts::new(
        &mut team.lane,
        &mut team.here.storage,
        client,
        &PureRustBulkCrypto,
        rng,
        held,
    );
    mutate_document_link_set(
        &mut ports,
        "meta-ctr-team",
        "ctr-mine",
        DocumentLinkSetOp::Link,
        SIGNED_AT,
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
        let (id, document) = team.document_in(&needs_key);
        team.lane.prime_verified_doc_projection(id, document);
        let sent = sent_by(&mut team, &needs_key, work);
        assert_eq!(sent.cited(), [3, 4], "{name}: {:?}", sent.result);
        assert_eq!(sent.group_reads(), 1, "{name}: {:?}", sent.result);
    }
}

/// The storage of this device, which another tab uses as well.
struct Shared<'s, 'd>(&'s RefCell<&'d mut NativeSqliteConnection>);

impl StoragePort for Shared<'_, '_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.0.borrow_mut().exec(query)
    }
}

/// `ctr-team` is shared with `dana` and the group. Returns it as it is now, and once the
/// folder above it has a new key.
fn shared_with(dana: &DeviceChainFixture, team: &Team) -> [Value; 2] {
    let (alice, rng) = (&team.alice, &mut SplitMixRng(6));
    let root = make_root_plan(&mut TestRng(5), ORG, "ctr-root", alice).writer_projection;
    let mut folder = folder_in(rng, &root, "ctr-team", alice);
    let target = target_of(dana);
    for recipient in [
        ContainerShareRecipient::User {
            target: &target,
            access_level: "read",
        },
        ContainerShareRecipient::Group {
            policy: &team.states[BEFORE],
            access_level: "write",
        },
    ] {
        folder = share_container_to(rng, &folder, alice, &recipient, SIGNED_AT).0;
    }
    let needs_key = rebase_container_writer_projection(&folder, &rekeyed(&root, alice)).unwrap();
    [folder, needs_key]
}

/// This device stored a Dana whom the server made up, before it compared people. Its first
/// request for a new folder cites an older group. Before it tries again, another tab reads
/// that the folder above has a new key, so that `ctr-team` needs one too.
#[test]
fn a_folder_that_changes_between_two_tries_is_compared_again() {
    let mut team = Team::new();
    let invented = build_device_chain_fixture_of(0x50);
    let [folder, needs_key] = shared_with(&build_device_chain_fixture(), &team);
    let (signers, newer) = (signer_keys_for(&[&team.alice]), &team.states[AFTER]);
    let groups = StringMap::from([(TEAM.to_owned(), team.states[BEFORE].clone())]);
    let storage = &mut team.here.storage;
    seed_container(storage, "ctr-root", ORG, None, true);
    seed_container(storage, "ctr-team", ORG, Some("ctr-root"), false);
    pin_fixture_root_identity(storage, &invented);
    let devices = read_on_the_page(&invented, false, storage);
    let (lane, rng) = (&mut team.lane, &mut SplitMixRng(0xF0DE));
    lane.register_synced_user_chain(&invented.root_sign_pk, &devices)
        .unwrap();
    lane.prime_verified_container_projection("ctr-team".to_owned(), folder);
    let intent = queue_a_folder(storage, rng);

    let storage = RefCell::new(storage);
    let mut tries = 0;
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        let known = policy_answer(&team.served[AFTER], request);
        if let Some(found) = known.or_else(|| introduce(&invented, request)) {
            return found;
        }
        if request
            .url
            .ends_with("/containers/writer-projections/query")
        {
            return encode_container_query_response(&[&needs_key]);
        }
        tries += 1;
        if tries > 1 {
            return stop(&Value::Null);
        }
        let mut tab = Shared(&storage);
        let author = &team.alice.author;
        accept_container_projection(
            &mut tab,
            crate::sync::ServedProjectionRef::from_wire(&needs_key),
            author,
            &signers,
            &groups,
            SIGNED_AT,
        )
        .unwrap();
        cites_an_older_group(newer)
    });
    let mut shared_storage = Shared(&storage);
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut held = Held::default();
    let mut ports = crate::sync::MutationPorts::new(
        lane,
        &mut shared_storage,
        &mut client,
        &PureRustBulkCrypto,
        rng,
        &mut held,
    );
    let result = replay_container_create_intent(&mut ports, &intent, false, SIGNED_AT);
    let sent = Repaired::new(http.requests, result.map(drop));
    assert_eq!(opened(&sent.writes, &invented.ep1_secret), 0);
    assert_eq!(sent.writes.len(), 1, "{:?}", sent.result);
    let expected = KeyingVerificationCode::HashMismatch;
    assert_refused("changed", sent.result, expected);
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
