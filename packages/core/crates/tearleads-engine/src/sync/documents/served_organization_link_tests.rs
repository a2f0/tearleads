//! A link gives the document's key to a folder. A server must not be able to
//! choose which folder that is.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::{
    delete_containers_cascade, get_container, upsert_container,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{
    DocumentLinkSetOp, mutate_document_link_set, replay_document_placement_intent,
};
use crate::sync::hex_lower;
use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::mutations::ContainerCreatePlan;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_at,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
    make_system_folder_plan, signer_keys_for, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::trust::served_organization_rule_tests::forget_removed_folders;
use crate::sync::trust::served_organization_tests::fixtures::{NOW, STRANGER};
use crate::sync::trust::served_organization_tests::{
    DOCUMENT, FOLDER, FOREIGN, HOME, World, document_in,
};
use crate::test_support::{FixedClock, TestRng, raw_resp, seed_container};

#[path = "document_link_set_own_folder_tests.rs"]
mod own_folder;

const TARGET: &str = "ctr-target";

pub(in crate::sync) type Introducer = Box<dyn Fn(&HttpRequest) -> Option<HttpResponse>>;

/// The checkpoints of something that this device never accepted.
pub(in crate::sync) const NOWHERE: [String; 0] = [];

/// Alice has `DOCUMENT` in `FOLDER` and wants it in `TARGET` too.
pub(in crate::sync) struct Link {
    pub(in crate::sync) world: World,
    pub(in crate::sync) exec: DefaultSyncLaneExecutor,
    pub(in crate::sync) document: Value,
    /// What the server sends for `TARGET`.
    served: Value,
    /// Whether the server refuses the first change it is sent.
    pub(in crate::sync) refuses_first: bool,
    pub(in crate::sync) sent: Vec<Value>,
    /// How often it was told to take the document out of a folder.
    unlinks: usize,
    /// How often it asked for the document or the folder.
    reads: usize,
    /// The folder that the document is in.
    pub(in crate::sync) home: ContainerCreatePlan,
    /// The server's answer to every other request, such as for attachments.
    pub(in crate::sync) listed: Value,
    /// The encrypted bytes of the attachment that the server lists, or the status
    /// that it answers with.
    pub(in crate::sync) file: Result<Vec<u8>, u16>,
    /// How often it was asked for them.
    pub(in crate::sync) downloads: usize,
    /// Optional extra HTTP responder for peer identities and device chains.
    pub(in crate::sync) introduce: Option<Introducer>,
}

impl Link {
    pub(in crate::sync) fn new(served: Value) -> Self {
        let mut world = World::new();
        seed_container(&mut world.db, TARGET, HOME, None, true);
        // Not what the stranger's folder of this id names.
        let mut target = get_container(&mut world.db, TARGET).unwrap().unwrap();
        target.metadata_document_id = Some("meta-home".to_owned());
        upsert_container(&mut world.db, &target).unwrap();
        let home = make_root_plan(&mut TestRng(51), HOME, FOLDER, &world.alice);
        let document = document_in(&world.alice, &home.writer_projection);
        let exec = world.lane();
        Self {
            world,
            exec,
            document,
            home,
            listed: json!({ "attachments": [] }),
            file: Err(404),
            downloads: 0,
            introduce: None,
            served,
            refuses_first: false,
            sent: Vec::new(),
            unlinks: 0,
            reads: 0,
        }
    }

    /// Links the document.
    pub(in crate::sync) fn link(&mut self) -> Result<bool, SyncError> {
        self.run(None)
    }

    /// Links the document, by way of `intent` if there is one.
    fn run(&mut self, intent: Option<&LocalIntentRecord>) -> Result<bool, SyncError> {
        let identity = self.world.stranger_identity();
        let refuse = Cell::new(self.refuses_first);
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
            if let Some(resp) = self.introduce.as_ref().and_then(|f| f(req)) {
                resp
            } else if req
                .url
                .ends_with(&format!("/auth/user-identity/{STRANGER}"))
            {
                json_resp(200, &identity)
            } else if req.url.contains("/auth/device-states/") {
                status_resp(404, &json!({ "error": "no devices" }))
            } else if req.url.ends_with("/documents/writer-projections/query") {
                encode_document_query_response(&self.document)
            } else if req.url.ends_with("/containers/writer-projections/query") {
                encode_container_query_response(&[&self.served])
            } else if req.url.ends_with("/link") && refuse.replace(false) {
                status_resp(409, &json!({ "error": "Document manifest is stale" }))
            } else if req.url.ends_with("/download") {
                match &self.file {
                    Ok(bytes) => json_resp(
                        200,
                        &json!({
                            "blobId": self.listed["attachments"][0]["blobId"],
                            "byteLength": bytes.len(),
                            "sha256": hex_lower(&sha256_bytes(bytes)),
                            "source": { "kind": "api" },
                        }),
                    ),
                    Err(status) => status_resp(*status, &json!({ "error": "no file" })),
                }
            } else if req.url.ends_with("/bytes") {
                raw_resp(200, self.file.clone().unwrap())
            } else {
                status_resp(200, &self.listed)
            }
        });
        let clock = FixedClock(2_000);
        let client = &mut authed_mock_client(&mut http, &clock);
        let (exec, db, crypto) = (&mut self.exec, &mut self.world.db, &PureRustBulkCrypto);
        let (rng, held) = (
            &mut SplitMixRng(0x4E1),
            &mut HeldProjectionCitations::default(),
        );
        let result = if let Some(intent) = intent {
            let mut ports = crate::sync::MutationPorts {
                exec,
                storage: db,
                client,
                crypto,
                rng,
                held,
            };
            replay_document_placement_intent(&mut ports, intent, NOW)
        } else {
            let link = DocumentLinkSetOp::Link;
            let mut ports = crate::sync::MutationPorts::new(exec, db, client, crypto, rng, held);
            mutate_document_link_set(&mut ports, DOCUMENT, TARGET, link, NOW)
                .map(|outcome| outcome.mutated)
        };
        let is_read = |req: &&RecordedRequest| req.url.ends_with("/writer-projections/query");
        self.reads = http.requests.iter().filter(is_read).count();
        let is_download = |req: &&RecordedRequest| req.url.ends_with("/bytes");
        self.downloads = http.requests.iter().filter(is_download).count();
        let is_unlink = |req: &&RecordedRequest| req.url.ends_with("/unlink");
        self.unlinks = http.requests.iter().filter(is_unlink).count();
        let links = http
            .requests
            .iter()
            .filter(|req| req.url.ends_with("/link"));
        self.sent = links.filter_map(|req| req.body.clone()).collect();
        result
    }

    /// How many of the requests give the document's key to whoever has the key of
    /// `folder`. The key is checked against the document's commitment.
    fn given_to(&self, folder: &ContainerCreatePlan) -> usize {
        let keys = StringMap::from([(
            folder.container_key_epoch_id.clone(),
            folder.container_kek.clone(),
        )]);
        let opens = |body: &&Value| {
            let bundle = &body["contentKeyBundle"];
            let commitment = self.document["contentKeyBundle"]["contentKeyCommitment"].as_str();
            let targets = bundle["targets"].as_array();
            unwrap_document_dek_from_targets(DOCUMENT, 1, commitment.unwrap(), targets, &keys)
                .unwrap()
                .is_some()
        };
        self.sent.iter().filter(opens).count()
    }
}

fn is_organization_refusal<T>(result: &Result<T, SyncError>) -> bool {
    matches!(result, Err(SyncError::Keying(refusal)) if refusal.kind
        == KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch))
}

/// `TARGET` as the stranger made it, where Alice may write.
fn false_target() -> (ContainerCreatePlan, Value) {
    let world = World::new();
    let plan = make_root_plan(&mut TestRng(52), FOREIGN, TARGET, &world.stranger);
    let shared = shared_with_alice(&world.stranger, &world.alice, &plan, "write");
    (plan, shared)
}

fn shared_with_alice(
    owner: &UserActor,
    alice: &UserActor,
    plan: &ContainerCreatePlan,
    access: &str,
) -> Value {
    let rng = &mut SplitMixRng(0x5A2E);
    share_container_at(rng, &plan.writer_projection, owner, alice, access, NOW).0
}

#[test]
fn a_document_is_not_linked_into_a_folder_served_in_another_organization() {
    let (theirs, served) = false_target();
    let mut case = Link::new(served);
    let known = get_container(&mut case.world.db, TARGET).unwrap();
    let result = case.link();
    assert_eq!(case.given_to(&theirs), 0, "the server has the key");
    assert_eq!(case.sent.len(), 0);
    assert!(is_organization_refusal(&result), "{result:?}");
    // Nothing of the refused folder is kept, neither a checkpoint nor its role.
    assert_eq!(case.world.checkpoints("container", TARGET), NOWHERE);
    assert_eq!(get_container(&mut case.world.db, TARGET).unwrap(), known);
}

/// A copy that this device has verified protects the first attempt only.
#[test]
fn a_refused_link_is_not_tried_again_with_a_folder_of_another_organization() {
    let (theirs, served) = false_target();
    let mut case = Link::new(served);
    let mine = make_root_plan(&mut TestRng(53), HOME, TARGET, &case.world.alice);
    case.exec
        .prime_verified_container_projection(TARGET.to_owned(), mine.writer_projection.clone());
    case.refuses_first = true;
    let result = case.link();
    assert_eq!(case.given_to(&theirs), 0, "the server has the key");
    assert_eq!((case.sent.len(), case.given_to(&mine)), (1, 1));
    assert!(is_organization_refusal(&result), "{result:?}");
}

/// The server took the folder away before it served a false one. The document has
/// an organization even if nothing is known of the folder.
#[test]
fn a_document_is_not_linked_into_an_unknown_folder_of_another_organization() {
    for never_seen in [false, true] {
        let (theirs, served) = false_target();
        let mut case = Link::new(served);
        delete_containers_cascade(&mut case.world.db, &[TARGET]).unwrap();
        if never_seen {
            forget_removed_folders(&mut case.world.db);
        }
        let result = case.link();
        assert_eq!(case.given_to(&theirs), 0, "the server has the key");
        assert_eq!(case.sent.len(), 0);
        assert!(is_organization_refusal(&result), "{result:?}");
        let pinned = case.world.checkpoints("container", TARGET);
        assert_eq!(pinned.is_empty(), !never_seen, "{pinned:?}");
    }
}

/// Bob made the folder and lets Alice do `access` there.
///
/// Not a real situation: Alice has a root folder in the same organization, and only
/// its founder can have one. These tests are about access, so the two folders need
/// no path between them.
fn folder_of_bob(id: &str, access: &str) -> (UserActor, Value) {
    let alice = World::new().alice;
    let bob = UserActor::new(&mut TestRng(54), HOME, "bob", "dev-b");
    let plan = make_root_plan(&mut TestRng(55), HOME, id, &bob);
    let shared = shared_with_alice(&bob, &alice, &plan, access);
    (bob, shared)
}

/// The device knows Bob and that he founded the organization.
fn trust(case: &mut Link, bob: &UserActor) {
    crate::test_support::seed_founder(&mut case.world.db, HOME, "bob");
    for (identity, key) in signer_keys_for(&[bob]) {
        case.exec
            .register_trusted_signer_key(identity, key)
            .unwrap();
    }
}

/// The server would answer 403, which parks the move. It must not be tried
/// forever because this device finds out first.
#[test]
fn a_link_without_write_access_is_parked_and_sends_nothing() {
    let (bob, readable) = folder_of_bob(TARGET, "read");
    let (_, linked_in) = folder_of_bob(FOLDER, "read");
    let alices = make_root_plan(&mut TestRng(56), HOME, TARGET, &World::new().alice);
    for (served, document) in [
        (readable, None),
        (
            alices.writer_projection.clone(),
            Some(document_in(&bob, &linked_in)),
        ),
    ] {
        let mut case = Link::new(served);
        trust(&mut case, &bob);
        case.document = document.unwrap_or(case.document);
        let intent = placement();
        upsert_local_intent(&mut case.world.db, &intent).unwrap();
        tearleads_client::repos::document_runtime::replace_intent_link_targets(
            &mut case.world.db,
            &intent.id,
            &intent.id,
            &[(
                tearleads_client::repos::document_runtime::IntentLinkOperation::Link,
                TARGET.to_owned(),
            )],
        )
        .unwrap();
        assert!(!case.run(Some(&intent)).unwrap());
        // One of each: nothing was cached that could be out of date.
        assert_eq!((case.sent.len(), case.reads), (0, 2));
        let lane = LocalIntentLane::DocumentPlacement;
        let parked = get_local_intent(&mut case.world.db, lane, DOCUMENT).unwrap();
        let parked = parked.expect("the move is still there");
        assert_eq!(parked.sync_status, LocalIntentSyncStatus::Denied);
        assert_eq!(parked.failure_code.as_deref(), Some("write_access_denied"));
    }
}

fn placement() -> LocalIntentRecord {
    LocalIntentRecord {
        id: "intent-1".to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        intent_type: "document.link".to_owned(),
        subject_id: DOCUMENT.to_owned(),
        local_id: None,
        target_container_id: TARGET.to_owned(),
        source_container_id: None,
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: LocalIntentSyncStatus::Pending,
        hold: LocalIntentHold::None,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: NOW.to_owned(),
        updated_at: NOW.to_owned(),
    }
}

/// Bob let Alice write there after this device last looked.
#[test]
fn a_link_goes_through_once_write_access_was_given() {
    let (bob, before) = folder_of_bob(TARGET, "read");
    let (_, now) = folder_of_bob(TARGET, "write");
    let mut case = Link::new(now);
    trust(&mut case, &bob);
    case.exec
        .prime_verified_container_projection(TARGET.to_owned(), before);
    assert!(case.link().unwrap());
    assert_eq!(case.sent.len(), 1);
}

/// If loading the document projection verifies `TARGET` as an ancestor and
/// refutes its stored system role, linking into `TARGET` must still abort.
#[test]
fn a_link_aborts_when_document_projection_refutes_target_role_first() {
    let mut world = World::new();
    let target_plan = make_root_plan(&mut TestRng(61), HOME, TARGET, &world.alice);
    let child_plan = make_system_folder_plan(
        &mut TestRng(62),
        &target_plan,
        FOLDER,
        "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc",
        &world.alice,
    );
    seed_container(&mut world.db, TARGET, HOME, None, true);
    let mut target = get_container(&mut world.db, TARGET).unwrap().unwrap();
    target.system_slot = Some("sys_v1_false_trash".to_owned());
    upsert_container(&mut world.db, &target).unwrap();
    let mut case = Link::new(target_plan.writer_projection);
    case.world = world;
    case.exec = case.world.lane();
    case.document = document_in(&case.world.alice, &child_plan.writer_projection);
    let err = case.link().unwrap_err();
    assert!(matches!(err, SyncError::FolderRoleRefuted), "{err}");
    assert_eq!(case.sent.len(), 0);
}
