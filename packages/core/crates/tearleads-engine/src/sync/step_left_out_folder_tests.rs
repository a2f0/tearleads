//! A folder that got no new key when its group did, because the server said that it was
//! deleted. Bob left the group and still has the folder's key, so nothing is written
//! there until the folder has a new one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::{BTreeSet, VecDeque};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::local_sync_notices::{
    list_local_sync_notices, record_folders_left_out,
};
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, ack_from_mutation_request, authed_mock_client,
    make_root_plan,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::SyncError;
use super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::executor_doc_ops::create_document_in_container;
use super::mutations::{
    ContainerCreatePlan, ContainerShareRecipient, build_container_share_plan, move_container,
    projection_with_current_ancestors, share_container,
};
use super::projection_cache_stale_tests::document_in;
use super::projections_wire::HeldProjectionCitations;
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_doc::DocumentSyncStepMachine;
use super::step_http::{
    ConcreteStepPorts, StepRuntimeDeps, SyncStepProgress, run_step_machine_blocking,
};
use super::step_machine_repair_tests::seed_queued_doc;
use super::step_recipient_refresh::MutationPorts;
use super::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Team, cited_version, policy_answer, stop,
};
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase};

const FOLDER: &str = "ctr-left-out";

type LanePorts = ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, SplitMixRng>;

/// The folder with a document in it, and a server that takes what is sent. An ordinary
/// folder looks the same if the server keeps its newer state back.
pub(super) struct LeftOut {
    pub(super) team: Team,
    /// How Alice made the folder.
    made: ContainerCreatePlan,
    /// The folder with the key that Bob has.
    pub(super) old: Value,
    /// Every folder that the server has.
    folders: RefCell<Vec<Value>>,
    pub(super) requests: Vec<RecordedRequest>,
}

impl LeftOut {
    /// This device has heard of the group's new key.
    pub(super) fn new() -> Self {
        let mut left_out = Self::unheard_of();
        left_out
            .team
            .read_folder_shared_with(AFTER, "ctr-after")
            .unwrap();
        left_out
    }

    /// This device has not heard of the group's new key.
    fn unheard_of() -> Self {
        let team = Team::new();
        let made = make_root_plan(&mut TestRng(5), ORG, FOLDER, &team.alice);
        let recipient = ContainerShareRecipient::Group {
            policy: &team.states[BEFORE],
            access_level: "write",
        };
        let rng = &mut SplitMixRng(7);
        let folder = &made.writer_projection;
        let (old, _) = share_container_to(rng, folder, &team.alice, &recipient, SIGNED_AT);
        Self {
            team,
            made,
            folders: RefCell::new(vec![old.clone()]),
            old,
            requests: Vec::new(),
        }
    }

    pub(super) fn document(&self, folder: &Value) -> (String, Value) {
        document_in(&self.team.alice, &self.made, folder)
    }

    /// Repairs the folders of the document, of which the lane holds a copy from before
    /// the group's new key.
    fn repair(&mut self) -> Result<Value, SyncError> {
        let (id, document) = self.document(&self.old);
        let mut step = RepairDocumentAncestorsStep::new(id, document);
        self.run_step(&mut step)
    }

    fn run_step(&mut self, step: &mut RepairDocumentAncestorsStep) -> Result<Value, SyncError> {
        let mut warmed = BTreeSet::new();
        self.run_machine(|deps, incoming| step.step(deps, incoming, &mut warmed))
    }

    /// Runs the steps of a machine against the server.
    pub(super) fn run_machine<T>(
        &mut self,
        step: impl FnMut(
            &mut StepRuntimeDeps<'_, LanePorts>,
            Option<Result<HttpResponse, PortError>>,
        ) -> Result<SyncStepProgress<T>, SyncError>,
    ) -> Result<T, SyncError> {
        self.run(|team, http| {
            run_step_machine_blocking(
                &mut team.lane,
                &mut team.here.storage,
                &mut authed_mock_client(http, &CLOCK),
                &PureRustBulkCrypto,
                &mut SplitMixRng(0xF0DE),
                &mut HeldProjectionCitations::default(),
                SIGNED_AT,
                step,
            )
        })
    }

    /// Runs `act` against the server, which knows the group's new key.
    pub(super) fn run<T>(
        &mut self,
        act: impl FnOnce(&mut Team, &mut dyn HttpPort) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let groups = self.team.served[AFTER].clone();
        let (alice, made) = (self.team.here.alice.actor(), &self.made);
        let folders = &self.folders;
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if let Some(group) = policy_answer(&groups, request) {
                return group;
            }
            if request.url.ends_with("/attachments") {
                return json_resp(200, &json!([]));
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap_or_default();
            let mut folders = folders.borrow_mut();
            let asked = |id: &Value| folders.iter().find(|folder| folder["containerId"] == *id);
            if request.url.ends_with("/documents/writer-projections/query") {
                let folder = asked(&json!(FOLDER)).unwrap();
                return encode_document_query_response(&document_in(&alice, made, folder).1);
            }
            if request
                .url
                .ends_with("/containers/writer-projections/query")
            {
                return match asked(&body["containerIds"][0]) {
                    Some(folder) => encode_container_query_response(&[folder]),
                    None => json_resp(403, &json!({ "error": "no access" })),
                };
            }
            if request.url.ends_with("/rekey") {
                return accept_new_key(&mut folders, &body);
            }
            stop(&body)
        });
        let result = act(&mut self.team, &mut http);
        self.requests = http.requests;
        result
    }

    /// The writes, by the last part of their path.
    pub(super) fn writes(&self) -> Vec<(&str, &Value)> {
        let written = self.requests.iter().filter_map(|request| {
            let (_, name) = request.url.rsplit_once('/')?;
            Some((name, request.body.as_ref()?))
        });
        written.filter(|(name, _)| *name != "query").collect()
    }

    /// The folder got its new key before `what` was sent, and Bob can open neither.
    fn assert_new_key_before(&mut self, what: &str) {
        let writes = self.writes();
        let names: Vec<&str> = writes.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, ["rekey", what]);
        assert_eq!(cited_version(writes[0].1), Some(4));
        let old_key = key_epoch_id(&self.old);
        let new_key = key_epoch_id(&self.folders.borrow()[0]).to_owned();
        let sent = writes[1].1.to_string();
        assert!(sent.contains(&new_key), "{what} uses the new key");
        assert!(!sent.contains(old_key), "{what} does not use Bob's key");
        assert_eq!(self.team.opened_by_bob(&self.requests), 0);
        self.assert_incidents(1);
    }

    fn assert_incidents(&mut self, count: usize) {
        let storage = &mut self.team.here.storage;
        let incidents = list_security_incidents(storage, 10).unwrap();
        assert_eq!(incidents.len(), count, "{incidents:?}");
        for incident in incidents {
            assert_eq!(incident.code, "rollback");
            assert_eq!(incident.object_id.as_deref(), Some(FOLDER));
        }
    }
}

fn key_epoch_id(folder: &Value) -> &str {
    let keks = folder["containerKeks"].as_array().unwrap();
    keks.last().unwrap()["containerKeyEpochId"]
        .as_str()
        .unwrap()
}

fn accept_new_key(folders: &mut [Value], request: &Value) -> HttpResponse {
    let id = &request["event"]["objectId"];
    let folder = folders
        .iter_mut()
        .find(|folder| folder["containerId"] == *id)
        .unwrap();
    let state = &folder["path"].as_array().unwrap().last().unwrap()["state"];
    let parent = state["parentContainerId"].as_str();
    let ack = ack_from_mutation_request(
        request,
        Some(state),
        Some(&request["keyring"]),
        parent,
        None,
    );
    *folder = build_updated_proj_from_req(folder, request, &ack);
    json_resp(200, &ack)
}

/// Every honest change of a group ends like this: the folder has its new key, and only
/// the copy held here is older.
#[test]
fn a_copy_from_before_the_groups_new_key_is_read_again() {
    let mut left_out = LeftOut::new();
    let renewed = left_out.team.renewed(&left_out.old);
    *left_out.folders.borrow_mut() = vec![renewed];
    let _ = left_out.repair().unwrap();
    assert!(left_out.writes().is_empty());
    left_out.assert_incidents(0);
}

#[test]
fn a_folder_that_is_back_gets_a_new_key_and_can_be_used_again() {
    let mut left_out = LeftOut::new();
    let storage = &mut left_out.team.here.storage;
    record_folders_left_out(storage, ORG, &[FOLDER], SIGNED_AT).unwrap();

    let document = left_out.repair().unwrap();
    let writes = left_out.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(cited_version(writes[0].1), Some(4));
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
    let used = key_epoch_id(&document["authorizingContainerPaths"][0]).to_owned();
    assert_eq!(used, key_epoch_id(&left_out.folders.borrow()[0]));
    assert_ne!(used, key_epoch_id(&left_out.old));
    left_out.assert_incidents(1);
    let storage = &mut left_out.team.here.storage;
    assert!(list_local_sync_notices(storage).unwrap().is_empty());

    let _ = left_out.repair().unwrap();
    assert!(left_out.writes().is_empty());
}

/// The page has read that Bob left, and the lane has not.
#[test]
fn a_group_that_is_behind_is_read_before_its_folders_are_judged() {
    let mut left_out = LeftOut::unheard_of();
    left_out.team.read_history_on_the_page();
    let _ = left_out.repair().unwrap();
    assert_eq!(left_out.writes().len(), 1);
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
    left_out.assert_incidents(1);
}

/// The app was restarted, and the lane has read no group yet.
#[test]
fn a_folder_is_compared_with_groups_that_the_lane_does_not_hold() {
    let mut left_out = LeftOut::unheard_of();
    left_out.team.read_history_on_the_page();
    left_out.team.restart_lane();
    let old = left_out.old.clone();
    let refused = left_out.run(|team, http| {
        let carol = team.here.carol.actor();
        let recipient = ContainerShareRecipient::User {
            target: &carol.target,
            access_level: "read",
        };
        let mut ports = MutationPorts {
            exec: &mut team.lane,
            storage: &mut team.here.storage,
            client: &mut authed_mock_client(http, &CLOCK),
            crypto: &PureRustBulkCrypto,
            rng: &mut SplitMixRng(0xF0DE),
            held: &mut HeldProjectionCitations::default(),
        };
        ports.retry_with_current(SIGNED_AT, |ports| {
            share_container(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                ports.held,
                FOLDER,
                old.clone(),
                &recipient,
                None,
                &ports.exec.mutation_context(SIGNED_AT),
                &mut StringMap::new(),
            )
        })
    });
    assert!(refused.is_err(), "the server takes no share");
    left_out.assert_new_key_before("share");
}

/// The server decides whether a write is allowed below a folder with an old key from
/// its parent, but not below one that Bob can open.
#[test]
fn nothing_is_written_below_a_folder_that_cannot_get_a_new_key() {
    let mut left_out = LeftOut::new();
    let alice = &left_out.team.alice;
    let below = folder_in(&mut SplitMixRng(3), &left_out.old, "ctr-below", alice);
    let carol = left_out.team.here.carol.actor();
    let recipient = ContainerShareRecipient::User {
        target: &carol.target,
        access_level: "read",
    };
    let (below, _) = share_container_to(&mut SplitMixRng(4), &below, alice, &recipient, SIGNED_AT);
    // The server denies access to the folder above.
    *left_out.folders.borrow_mut() = vec![below.clone()];

    let document = json!({ "authorizingContainerPaths": [&below] });
    let mut step = RepairDocumentAncestorsStep::new("doc-1".to_owned(), document);
    step.phase = RepairPhase::NextTarget;
    step.targets = VecDeque::from(["ctr-below".to_owned()]);
    let in_the_lane = left_out.run_step(&mut step);
    let on_the_page = left_out.run(|team, http| {
        projection_with_current_ancestors(
            &mut team.here.storage,
            &mut authed_mock_client(http, &CLOCK),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xF0DE),
            &mut HeldProjectionCitations::default(),
            "ctr-below",
            below,
            &team.lane.mutation_context(SIGNED_AT),
            &mut StringMap::new(),
        )
    });
    for refused in [in_the_lane, on_the_page] {
        assert!(
            matches!(&refused, Err(SyncError::ContainerKekRepairInaccessible { container_id }) if container_id == FOLDER),
            "{refused:?}"
        );
    }
    assert!(left_out.writes().is_empty());
}

#[test]
fn an_edit_is_sent_after_the_folders_new_key() {
    let mut left_out = LeftOut::new();
    let (id, _) = left_out.document(&left_out.old);
    let update_id = "11111111-2222-4333-8444-555555555501";
    seed_queued_doc(&mut left_out.team.here.storage, "local-1", &id, update_id);
    let mut machine = DocumentSyncStepMachine::new("documents", "local-1", &id);
    let refused = left_out.run_machine(|deps, incoming| machine.step(deps, incoming));
    assert!(refused.is_err(), "the server takes no edit");
    left_out.assert_new_key_before("sync");
}

#[test]
fn a_document_is_made_in_the_folder_after_its_new_key() {
    let mut left_out = LeftOut::new();
    let refused = left_out.run(|team, http| {
        create_document_in_container(
            &mut team.lane,
            &mut team.here.storage,
            &mut authed_mock_client(http, &CLOCK),
            &mut SplitMixRng(0xF0DE),
            &mut HeldProjectionCitations::default(),
            "documents",
            "local-1",
            FOLDER,
            None,
            SIGNED_AT,
        )
    });
    assert!(refused.is_err(), "the server takes no document");
    left_out.assert_new_key_before("documents");
}

#[test]
fn a_document_is_linked_to_the_folder_after_its_new_key() {
    let mut left_out = LeftOut::new();
    let elsewhere = make_root_plan(&mut TestRng(6), ORG, "ctr-from", &left_out.team.alice);
    let from = elsewhere.writer_projection.clone();
    let (id, document) = document_in(&left_out.team.alice, &elsewhere, &from);
    left_out.folders.borrow_mut().push(from);
    let lane = &mut left_out.team.lane;
    lane.prime_verified_doc_projection(id.clone(), document);
    let refused = left_out.run(|team, http| {
        mutate_document_link_set(
            &mut team.lane,
            &mut team.here.storage,
            &mut authed_mock_client(http, &CLOCK),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xF0DE),
            &mut HeldProjectionCitations::default(),
            &id,
            FOLDER,
            DocumentLinkSetOp::Link,
            SIGNED_AT,
        )
    });
    assert!(refused.is_err(), "the server takes no link");
    left_out.assert_new_key_before("link");
}

#[test]
fn a_folder_is_moved_into_the_folder_after_its_new_key() {
    let mut left_out = LeftOut::new();
    let alice = &left_out.team.alice;
    let parent = make_root_plan(&mut TestRng(6), ORG, "ctr-from", alice);
    let moved = folder_in(
        &mut SplitMixRng(3),
        &parent.writer_projection,
        "ctr-moved",
        alice,
    );
    left_out.folders.borrow_mut().push(moved.clone());
    let into = left_out.old.clone();
    let refused = left_out.run(|team, http| {
        let ctx = team.lane.mutation_context(SIGNED_AT);
        move_container(
            &mut team.here.storage,
            &mut authed_mock_client(http, &CLOCK),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xF0DE),
            &mut HeldProjectionCitations::default(),
            &moved,
            &into,
            false,
            &ctx,
            &mut StringMap::new(),
        )
    });
    assert!(refused.is_err(), "the server takes no move");
    left_out.assert_new_key_before("move");
}

/// A share cites the group as it is now, after which Bob's key would pass for the
/// current one.
#[test]
fn a_share_is_not_planned_under_the_old_key() {
    let left_out = LeftOut::new();
    let (team, groups) = (&left_out.team, left_out.team.lane.group_policies());
    let carol = team.here.carol.actor();
    let recipient = ContainerShareRecipient::User {
        target: &carol.target,
        access_level: "read",
    };
    let plan = |folder: &Value| {
        build_container_share_plan(
            &PureRustBulkCrypto,
            &mut SplitMixRng(8),
            folder,
            &recipient,
            &team.alice.author,
            &team.alice.caller_keys(),
            groups,
            &RecipientCheckpoints::none(),
            &StringMap::new(),
            SIGNED_AT,
        )
    };
    assert!(matches!(plan(&left_out.old), Err(SyncError::Protocol(_))));
    assert!(plan(&team.renewed(&left_out.old)).is_ok());
}
