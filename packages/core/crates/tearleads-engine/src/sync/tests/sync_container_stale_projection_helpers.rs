//! A container that changed, the older states of it that a server could keep, and
//! a server to run each container mutation against.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::sync_container_query_helpers::{
    encode_container_query_response, share_container_at, share_container_with_writer,
};
use super::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, ack_from_mutation_request,
    authed_mock_client, make_ctx, make_root_plan, signer_keys_for, status_resp,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::crypto_kek_wrap::unwrap_container_kek_from_wrap;
use crate::sync::mutations::{
    ChildContainerCreateInput, ContainerCreatePlan, ContainerMutationContext,
    ContainerProjectionWire, ContainerRotationPlanInput, ContainerShareRecipient,
    GroupPrincipalPolicyRef, MoveMode, MovedContainerOutcome, SyncLanePorts,
    build_child_container_create_plan, build_container_rekey_plan, create_container,
    move_container, rebase_container_writer_projection, rekey_container,
    repair_document_ancestors_standalone, revoke_container, share_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::step_projection_checkpoints::accept_container_projection;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) const NOW: &str = "2026-04-01T00:00:00.000Z";

/// Bob could write to `root` in `shared` and was removed in `current`, which
/// gave it a new key. Alice's device has verified `current`.
pub(crate) struct World {
    pub(crate) db: NativeSqliteConnection,
    pub(crate) alice: UserActor,
    pub(crate) bob: UserActor,
    pub(crate) carol: UserActor,
    pub(crate) root: ContainerCreatePlan,
    pub(crate) shared: Value,
    pub(crate) current: Value,
    /// Another root of Alice's, which never changed.
    pub(crate) other: ContainerCreatePlan,
    /// A folder in `root`, from before Bob had access, and the same folder after
    /// Alice gave Bob access to it and took it away again.
    pub(crate) child_shared: Value,
    pub(crate) child_current: Value,
    /// The group policies that an operation holds.
    pub(crate) groups: StringMap<GroupPrincipalPolicyRef>,
    rng: TestRng,
    _dir: TempTestDir,
}

/// A folder that Alice made in `parent`.
pub(crate) fn folder_in(
    rng: &mut impl RngPort,
    parent: &Value,
    id: &str,
    alice: &UserActor,
) -> Value {
    folder_plan_in(rng, parent, id, alice).writer_projection
}

pub(crate) fn folder_plan_in(
    rng: &mut impl RngPort,
    parent: &Value,
    id: &str,
    alice: &UserActor,
) -> ContainerCreatePlan {
    build_child_container_create_plan(
        &PureRustBulkCrypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some(id),
            metadata_document_id: Some(&format!("meta-{id}")),
            system_slot: None,
            parent_projection: parent,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: &alice.caller_keys(),
            group_policies: &StringMap::new(),
            known_keks: &StringMap::new(),
            signed_at: NOW,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap()
}

/// `projection` once `user`, the only one with access, gave it a new key.
pub(crate) fn rekeyed(projection: &Value, user: &UserActor) -> Value {
    rekeyed_for(projection, user, &StringMap::new())
}

/// [`rekeyed`] for a container that is shared with `groups`.
pub(crate) fn rekeyed_for(
    projection: &Value,
    user: &UserActor,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Value {
    let user_id = user.author.signer_user_id.clone();
    let level = projection["containerKeks"].as_array().unwrap().last();
    let epoch = level.unwrap()["containerKeyEpoch"].as_u64().unwrap();
    build_container_rekey_plan(
        &PureRustBulkCrypto,
        // Every new key of a folder is another one.
        &mut SplitMixRng(0x600 + epoch),
        &ContainerRotationPlanInput {
            projection,
            keyring_entries_override: None,
            author: &user.author,
            caller_keys: &user.caller_keys(),
            user_targets: &StringMap::from([(user_id, user.target.clone())]),
            group_policies: groups,
            known_keks: &StringMap::new(),
            signed_at: NOW,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap()
    .writer_projection
}

/// Replays the move of `container_id` with the copies that the server has now.
pub(crate) fn replay_move(
    lane: &mut SyncLanePorts<
        '_,
        '_,
        NativeSqliteConnection,
        impl HttpPort,
        PureRustBulkCrypto,
        FixedClock,
        impl RngPort,
    >,
    [container_id, destination_id]: [&str; 2],
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<MovedContainerOutcome, SyncError> {
    let source = lane.fetch_container(container_id, ctx)?;
    let destination = lane.fetch_container(destination_id, ctx)?;
    let [source, destination] = [&source, &destination].map(ContainerProjectionWire::from_wire);
    move_container(lane, source, destination, MoveMode::Replay, ctx, known_keks)
}

fn revoke_bob(world_rng: &mut TestRng, alice: &UserActor, bob: &UserActor, proj: &Value) -> Value {
    let dir = TempTestDir::new("ctr-stale-author");
    let mut db = open_chacha_db(&dir, "author.db", 9);
    let keys = alice.caller_keys();
    let targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let groups = StringMap::new();
    let signers = signer_keys_for(&[alice, bob]);
    let ctx = make_ctx(alice, &keys, &targets, &groups, &signers);
    let before = proj["path"].as_array().unwrap().last().unwrap()["state"].clone();
    let mut http = DynamicMockHttp::new(move |req: &HttpRequest| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&before), None, None, None),
        )
    });
    let clock = FixedClock(1_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut lane = crate::sync::mutations::SyncLanePorts::new(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        world_rng,
        &mut held,
    );
    revoke_container(
        &mut lane,
        crate::sync::mutations::ContainerProjectionWire::from_wire(proj),
        "user",
        "bob",
        &ctx,
        &mut StringMap::new(),
    )
    .unwrap()
    .writer_projection
}

impl World {
    pub(crate) fn new() -> Self {
        let dir = TempTestDir::new("ctr-stale");
        let db = open_chacha_db(&dir, "client.db", 2);
        let mut rng = TestRng(23);
        let mut wrap_rng = SplitMixRng(0xA11C_E000_0000_0007);
        let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
        let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
        let carol = UserActor::new(&mut rng, "org-1", "carol", "dev-c");
        let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
        let other = make_root_plan(&mut rng, "org-1", "ctr-other", &alice);
        let (shared, _) =
            share_container_with_writer(&mut wrap_rng, &root.writer_projection, &alice, &bob, NOW);
        let current = revoke_bob(&mut rng, &alice, &bob, &shared);
        let child = folder_in(&mut rng, &other.writer_projection, "ctr-child", &alice);
        let (child_shared, _) =
            share_container_with_writer(&mut wrap_rng, &child, &alice, &bob, NOW);
        let child_current = revoke_bob(&mut rng, &alice, &bob, &child_shared);
        Self {
            db,
            alice,
            bob,
            carol,
            root,
            shared,
            current,
            other,
            child_shared,
            child_current,
            groups: StringMap::new(),
            rng,
            _dir: dir,
        }
    }

    /// `projection` after Alice removed Bob from it.
    pub(crate) fn revoke_bob(&mut self, projection: &Value) -> Value {
        revoke_bob(&mut self.rng, &self.alice, &self.bob, projection)
    }

    /// This device has verified the current states.
    pub(crate) fn up_to_date() -> Self {
        let mut world = Self::new();
        let signers = signer_keys_for(&[&world.alice]);
        for projection in [&world.current, &world.child_current] {
            accept_container_projection(
                &mut world.db,
                crate::sync::ServedProjectionRef::from_wire(projection),
                &world.alice.author,
                &signers,
                &StringMap::new(),
                NOW,
            )
            .unwrap();
        }
        world
    }

    /// `projection` once its parent, `other`, has a new key that the folder
    /// does not follow yet.
    pub(crate) fn behind_its_parent(&self, projection: &Value) -> Value {
        let next_other = rekeyed(&self.other.writer_projection, &self.alice);
        rebase_container_writer_projection(projection, &next_other).unwrap()
    }

    /// A root with the id of `root` that Bob made and shared with Alice.
    pub(crate) fn bobs_root(&mut self) -> Value {
        let made = make_root_plan(&mut self.rng, "org-1", "ctr-root", &self.bob);
        let rng = &mut SplitMixRng(5);
        let root = &made.writer_projection;
        share_container_at(rng, root, &self.bob, &self.alice, "admin", NOW).0
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Op<'a> {
    Share(&'a Value),
    Rekey(&'a Value),
    Revoke(&'a Value),
    Move(&'a Value, &'a Value),
    Create(&'a Value),
    ReplayMove(&'a str, &'a str),
    RepairForDocument(&'a str),
}

pub(crate) struct Sent {
    pub(crate) queries: usize,
    pub(crate) writes: Vec<RecordedRequest>,
    pub(crate) result: Result<(), SyncError>,
}

impl Sent {
    pub(crate) fn cites(&self, projection: &Value) -> bool {
        let state = projection["path"].as_array().unwrap().last().unwrap();
        self.writes.last().unwrap().body.as_ref().unwrap()["event"]["previousManifestHash"]
            == state["manifestHash"]
    }
}

pub(crate) type Answer<'a> = &'a dyn Fn(&Value) -> HttpResponse;

/// Runs `op` against a server that answers queries with `served`, the first
/// write with `first_write` and every other write with an error.
pub(crate) fn run(
    world: &mut World,
    op: Op<'_>,
    served: &[&Value],
    first_write: Option<Answer<'_>>,
) -> Sent {
    let keys = world.alice.caller_keys();
    let targets = StringMap::from([
        ("alice".to_owned(), world.alice.target.clone()),
        ("bob".to_owned(), world.bob.target.clone()),
        ("carol".to_owned(), world.carol.target.clone()),
    ]);
    let signers = signer_keys_for(&[&world.alice, &world.bob, &world.carol]);
    let ctx = make_ctx(&world.alice, &keys, &targets, &world.groups, &signers);
    let mut first_write = first_write;
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if req.url.ends_with("/containers/writer-projections/query") {
            let id = &body["containerIds"][0];
            let found = served.iter().find(|p| p["containerId"] == *id);
            return encode_container_query_response(&[found.expect("asked for an unknown id")]);
        }
        match first_write.take() {
            Some(answer) => answer(&body),
            None => status_resp(500, &json!({ "error": "kept what it was sent" })),
        }
    });
    let clock = FixedClock(2_000);
    let (db, rng) = (&mut world.db, &mut SplitMixRng(0xC0DE));
    let held = &mut HeldProjectionCitations::default();
    let known: &mut StringMap<Zeroizing<[u8; 32]>> = &mut StringMap::new();
    let aes = &PureRustBulkCrypto;
    let client = &mut authed_mock_client(&mut http, &clock);
    let mut lane = crate::sync::mutations::SyncLanePorts::new(db, client, aes, rng, held);
    let result = match op {
        Op::Share(p) => {
            let id = p["containerId"].as_str().unwrap();
            let carol = ContainerShareRecipient::User {
                target: &world.carol.target,
                access_level: "read",
            };
            let p = p.clone();
            share_container(&mut lane, id, p, &carol, None, &ctx, known).map(drop)
        }
        Op::Rekey(p) => rekey_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(p),
            None,
            &ctx,
            known,
        )
        .map(drop),
        Op::Revoke(p) => revoke_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(p),
            "user",
            "bob",
            &ctx,
            known,
        )
        .map(drop),
        Op::Move(p, to) => move_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(p),
            crate::sync::mutations::ContainerProjectionWire::from_wire(to),
            MoveMode::Direct,
            &ctx,
            known,
        )
        .map(drop),
        Op::ReplayMove(id, to) => replay_move(&mut lane, [id, to], &ctx, known).map(drop),
        Op::Create(p) => {
            let spec = crate::sync::mutations::CreateContainerSpec {
                container_id: Some("ctr-new"),
                metadata_document_id: Some("meta-new"),
                system_slot: None,
                initial_group_grants: &[],
            };
            create_container(&mut lane, p.clone(), &spec, &ctx, known).map(drop)
        }
        Op::RepairForDocument(id) => {
            let ids = [id.to_owned()];
            let document = json!({ "authorizingContainerPaths": [] });
            repair_document_ancestors_standalone(
                &mut lane,
                crate::sync::mutations::DocumentProjectionWire::from_wire(&document),
                Some(&ids),
                &ctx,
                known,
            )
            .map(drop)
        }
    };
    let (queries, writes): (Vec<_>, Vec<_>) = http
        .requests
        .into_iter()
        .partition(|r| r.url.ends_with("/containers/writer-projections/query"));
    Sent {
        queries: queries.len(),
        writes,
        result,
    }
}

/// How many wrapped keys in `requests` Bob can open: those wrapped to him, and
/// those wrapped to the key of `ctr-root` from before he was removed.
pub(crate) fn opened_by_bob(requests: &[RecordedRequest], world: &World) -> usize {
    let old =
        derive_container_kek_wrapping_key_pair("ctr-root", &world.root.container_kek).unwrap();
    let old_fp = crate::sync::hex_lower(&tearleads_core::hash::sha256_bytes(&old.public_key));
    let bob = (
        world.bob.kem_sk.as_slice(),
        world.bob.target.key_fingerprint.as_str(),
    );
    opened_with(requests, &[bob, (&old.secret_key, &old_fp)])
}

/// How many wrapped container keys in `requests` the secret keys open, each given
/// with its fingerprint.
pub(crate) fn opened_with(requests: &[RecordedRequest], keys: &[(&[u8], &str)]) -> usize {
    let mut opened = 0;
    let mut stack: Vec<&Value> = requests.iter().filter_map(|r| r.body.as_ref()).collect();
    while let Some(value) = stack.pop() {
        if let (Some(kem), Some(wrapped)) = (
            value["kemCipherText"].as_str(),
            value["wrappedKey"].as_str(),
        ) {
            opened += keys
                .iter()
                .filter(|(sk, fp)| unwrap_container_kek_from_wrap(sk, fp, kem, wrapped).is_ok())
                .count();
        }
        match value {
            Value::Array(items) => stack.extend(items),
            Value::Object(map) => stack.extend(map.values()),
            _ => {}
        }
    }
    opened
}

pub(crate) fn assert_refused(
    label: &str,
    result: Result<(), SyncError>,
    expected: KeyingVerificationCode,
) {
    let Err(SyncError::Keying(refusal)) = result else {
        panic!("{label}: {result:?}");
    };
    assert_eq!(
        refusal.kind,
        KeyingRefusalKind::Verification(expected),
        "{label}: {refusal}"
    );
}
