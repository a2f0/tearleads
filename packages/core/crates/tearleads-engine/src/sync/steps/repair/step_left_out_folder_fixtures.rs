//! A folder that lacks the newer key of its group, and a server that has it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use tearleads_core::canonical::StringSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync::tests::sync_container_stale_projection_helpers::rekeyed;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, ack_from_mutation_request, authed_mock_client,
    make_root_plan,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{
    DocumentLinkSetOp, DocumentLinkSetOutcome, mutate_document_link_set,
};
use crate::sync::mutations::{
    ContainerCreatePlan, ContainerShareRecipient, GroupPrincipalPolicyRef,
    rebase_container_writer_projection,
};
use crate::sync::proj::projection_cache_stale_tests::document_in;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::doc::step_doc_refused_fixtures::{answer_sync, carries_an_edit};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Team, cited_version, policy_answer, stop,
};
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepRuntimeDeps, SyncStepProgress, run_step_machine_blocking,
};
use crate::sync::steps::step_machine_repair_tests::seed_typed_places_from_projection;

pub(crate) const FOLDER: &str = "ctr-left-out";

type LanePorts = ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, SplitMixRng>;

/// The folder with a document in it, and a server that takes what is sent. An ordinary
/// folder looks the same if the server keeps its newer state back.
pub(crate) struct LeftOut {
    pub(crate) team: Team,
    /// How Alice made the folder.
    made: ContainerCreatePlan,
    /// The folder with the key that Bob has.
    pub(crate) old: Value,
    /// Every folder that the server has, from the root down.
    pub(crate) folders: RefCell<Vec<Value>>,
    /// Served instead of the document that Alice made with the folder.
    pub(in crate::sync) document: Option<Value>,
    /// Somebody gives the topmost folder a new key whenever the document is asked for.
    pub(in crate::sync) is_restless: bool,
    /// The server's answer about a group breaks off in the middle.
    pub(in crate::sync) cuts_groups_off: bool,
    pub(crate) requests: Vec<RecordedRequest>,
    /// How often [`Self::rng`] was asked for.
    passes: u64,
}

impl LeftOut {
    /// This device has heard of the group's new key.
    pub(crate) fn new() -> Self {
        let mut left_out = Self::unheard_of();
        left_out.hear_of_the_key();
        left_out
    }

    pub(in crate::sync) fn hear_of_the_key(&mut self) {
        let read = self.team.read_folder_shared_with(AFTER, "ctr-after");
        read.unwrap();
    }

    /// This device has not heard of the group's new key.
    pub(in crate::sync) fn unheard_of() -> Self {
        let team = Team::new();
        let group = team.states[BEFORE].clone();
        Self::shared_with(team, &group)
    }

    /// The folder has the key from when the team was in the state `group`.
    pub(in crate::sync) fn shared_with(team: Team, group: &GroupPrincipalPolicyRef) -> Self {
        let made = make_root_plan(&mut TestRng(5), ORG, FOLDER, &team.alice);
        let recipient = ContainerShareRecipient::Group {
            policy: group,
            access_level: "write",
        };
        let rng = &mut SplitMixRng(7);
        let folder = &made.writer_projection;
        let (old, _) = share_container_to(rng, folder, &team.alice, &recipient, SIGNED_AT);
        Self::of(team, made, vec![old])
    }

    /// The last one of `folders` is the one that Alice `made` with the document.
    pub(in crate::sync) fn of(team: Team, made: ContainerCreatePlan, folders: Vec<Value>) -> Self {
        Self {
            team,
            made,
            old: folders.last().unwrap().clone(),
            folders: RefCell::new(folders),
            document: None,
            is_restless: false,
            cuts_groups_off: false,
            requests: Vec::new(),
            passes: 0,
        }
    }

    /// The randomness of one pass. No other pass makes the same keys.
    pub(in crate::sync) const fn rng(&mut self) -> SplitMixRng {
        self.passes += 1;
        SplitMixRng(0xF0DE + self.passes)
    }

    pub(in crate::sync) fn document(&self, folder: &Value) -> (String, Value) {
        document_in(&self.team.alice, &self.made, folder)
    }

    /// Repairs the folders of the document, of which the lane holds a copy from before
    /// the group's new key.
    pub(in crate::sync) fn repair(&mut self) -> Result<Value, SyncError> {
        let (id, document) = self.document(&self.old);
        let mut step = RepairDocumentAncestorsStep::new(id, document);
        self.run_step(&mut step)
    }

    pub(in crate::sync) fn run_step(
        &mut self,
        step: &mut RepairDocumentAncestorsStep,
    ) -> Result<Value, SyncError> {
        let mut warmed = StringSet::new();
        self.run_machine(|deps, incoming| step.step(deps, incoming, &mut warmed))
    }

    /// Runs the steps of a machine against the server.
    pub(in crate::sync) fn run_machine<T>(
        &mut self,
        step: impl FnMut(
            &mut StepRuntimeDeps<'_, LanePorts>,
            Option<Result<HttpResponse, PortError>>,
        ) -> Result<SyncStepProgress<T>, SyncError>,
    ) -> Result<T, SyncError> {
        let mut rng = self.rng();
        self.run(|team, http| {
            run_step_machine_blocking(
                &mut team.lane,
                &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
                    &mut team.here.storage,
                    &mut authed_mock_client(http, &CLOCK),
                    &PureRustBulkCrypto,
                    &mut rng,
                    &mut HeldProjectionCitations::default(),
                ),
                SIGNED_AT,
                step,
            )
        })
    }

    /// Runs `act` against the server, which knows the group's new key.
    pub(crate) fn run<T>(
        &mut self,
        act: impl FnOnce(&mut Team, &mut dyn HttpPort) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let seed_doc = self.document.clone().or_else(|| {
            let folders = self.folders.borrow();
            let folder = find(&folders, &self.old["containerId"])?;
            Some(document_in(&self.team.here.alice.actor(), &self.made, folder).1)
        });
        if let Some(ref doc) = seed_doc {
            seed_typed_places_from_projection(
                &mut self.team.here.storage,
                "documents",
                "local-1",
                doc,
            );
        }
        let groups = self.team.served[AFTER].clone();
        let (alice, made) = (self.team.here.alice.actor(), &self.made);
        let (folders, home) = (&self.folders, &self.old["containerId"]);
        let (document, is_restless) = (&self.document, self.is_restless);
        let cuts_groups_off = self.cuts_groups_off;
        let mut asked = 0;
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            asked += 1;
            assert!(
                asked < 50,
                "the device does not stop asking: {}",
                request.url
            );
            if let Some(mut group) = policy_answer(&groups, request) {
                if cuts_groups_off {
                    group.body.truncate(group.body.len() / 2);
                }
                return group;
            }
            if request.url.ends_with("/attachments") {
                return json_resp(200, &json!({ "attachments": [] }));
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap_or_default();
            let mut folders = folders.borrow_mut();
            if request.url.ends_with("/documents/writer-projections/query") {
                if is_restless {
                    let next = rekeyed(&folders[0], &alice);
                    keep(&mut folders, &next);
                }
                let folder = find(&folders, home).unwrap();
                let made_there = || document_in(&alice, made, folder).1;
                return encode_document_query_response(
                    &document.clone().unwrap_or_else(made_there),
                );
            }
            if request
                .url
                .ends_with("/containers/writer-projections/query")
            {
                let asked = body["containerIds"].as_array().unwrap().iter();
                let found: Option<Vec<&Value>> = asked.map(|id| find(&folders, id)).collect();
                return match found {
                    Some(found) => encode_container_query_response(&found),
                    None => json_resp(403, &json!({ "error": "no access" })),
                };
            }
            if request.url.ends_with("/rekey") {
                return accept_new_key(&mut folders, &body);
            }
            if request.url.ends_with("/sync") && !carries_an_edit(&body) {
                let doc_id = request.url.rsplit('/').nth(1).unwrap_or("doc");
                return answer_sync(doc_id, &body, None, false);
            }
            stop(&body)
        });
        let result = act(&mut self.team, &mut http);
        self.requests = http.requests;
        result
    }

    pub(super) fn link_document(
        &mut self,
        document_id: &str,
        folder: &str,
    ) -> Result<DocumentLinkSetOutcome, SyncError> {
        self.run(|team, http| {
            let mut client = authed_mock_client(http, &CLOCK);
            let mut rng = SplitMixRng(0xF0DE);
            let mut held = HeldProjectionCitations::default();
            let mut ports = crate::sync::MutationPorts::new(
                &mut team.lane,
                &mut team.here.storage,
                &mut client,
                &PureRustBulkCrypto,
                &mut rng,
                &mut held,
            );
            mutate_document_link_set(
                &mut ports,
                document_id,
                folder,
                DocumentLinkSetOp::Link,
                SIGNED_AT,
            )
        })
    }

    /// How often the server was asked for the group, and for any group or organization.
    pub(in crate::sync) fn policy_reads(&self) -> (usize, usize) {
        let reads = |path: &str| {
            let urls = self.requests.iter().map(|request| &request.url);
            urls.filter(|url| url.contains(path)).count()
        };
        let group = format!("/principals/group/{TEAM}/policy");
        (reads(&group), reads("/principals/"))
    }

    /// The writes, by the last part of their path.
    pub(crate) fn writes(&self) -> Vec<(&str, &Value)> {
        let written = self.requests.iter().filter_map(|request| {
            let (_, name) = request.url.rsplit_once('/')?;
            Some((name, request.body.as_ref()?))
        });
        written
            .filter(|(name, body)| *name != "query" && (*name != "sync" || carries_an_edit(body)))
            .collect()
    }

    #[track_caller]
    pub(in crate::sync) fn assert_nothing_written(&self) {
        let writes = self.writes();
        assert!(writes.is_empty(), "{writes:?}");
    }

    /// The folders that got a new key, in order.
    pub(in crate::sync) fn renewed(&self) -> Vec<&str> {
        let mut writes = self.writes();
        writes.retain(|(name, _)| *name == "rekey");
        let ids = writes.iter().map(|(_, body)| &body["event"]["objectId"]);
        ids.map(|id| id.as_str().unwrap()).collect()
    }

    /// The folder got its new key before `what` was sent, and Bob can open neither.
    pub(in crate::sync) fn assert_new_key_before(&mut self, what: &str) {
        let writes = self.writes();
        let names: Vec<&str> = writes.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, ["rekey", what]);
        assert_eq!(cited_version(writes[0].1), Some(4));
        let old_key = key_epoch_id(&self.old);
        let folders = self.folders.borrow();
        let new_key = key_epoch_id(find(&folders, &self.old["containerId"]).unwrap()).to_owned();
        drop(folders);
        let sent = writes[1].1.to_string();
        assert!(sent.contains(&new_key), "{what} uses the new key");
        assert!(!sent.contains(old_key), "{what} does not use Bob's key");
        assert_eq!(self.team.opened_by_bob(&self.requests), 0);
        self.assert_incidents(1);
    }

    pub(in crate::sync) fn assert_incidents(&mut self, count: usize) {
        let storage = &mut self.team.here.storage;
        let incidents = list_security_incidents(storage, 10).unwrap();
        assert_eq!(incidents.len(), count, "{incidents:?}");
        for incident in incidents {
            assert_eq!(incident.code, "rollback");
            assert_eq!(incident.object_id.as_deref(), Some(FOLDER));
        }
    }
}

fn find<'a>(folders: &'a [Value], id: &Value) -> Option<&'a Value> {
    folders.iter().find(|folder| folder["containerId"] == *id)
}

/// Puts `next` in the place of its older state, also above the folders below it.
pub(in crate::sync) fn keep(folders: &mut [Value], next: &Value) {
    for folder in folders {
        if folder["containerId"] == next["containerId"] {
            *folder = next.clone();
        } else if let Some(below) = rebase_container_writer_projection(folder, next) {
            *folder = below;
        }
    }
}

pub(crate) fn key_epoch_id(folder: &Value) -> &str {
    let keks = folder["containerKeks"].as_array().unwrap();
    keks.last().unwrap()["containerKeyEpochId"]
        .as_str()
        .unwrap()
}

fn accept_new_key(folders: &mut [Value], request: &Value) -> HttpResponse {
    let folder = find(folders, &request["event"]["objectId"]).unwrap();
    let state = &folder["path"].as_array().unwrap().last().unwrap()["state"];
    let parent = state["parentContainerId"].as_str();
    let ack = ack_from_mutation_request(
        request,
        Some(state),
        Some(&request["keyring"]),
        parent,
        None,
    );
    let next = build_updated_proj_from_req(folder, request, &ack);
    keep(folders, &next);
    json_resp(200, &ack)
}
