//! A group that Bob was removed from elsewhere, and a server that a lane of this
//! device asks for a rekey.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, VerifiedPrincipalHistorySummary,
};
use crate::admin::policy_mutations::PrincipalGrantEntry;
use crate::admin::policy_snapshot::{
    group_policy_ref, load_cached_group_policy, opened_group_keys,
};
use crate::admin_group_commit_fixtures::{
    ADMINS, ALICE, BOB, CONTAINER, ORG, Organization, SIGNED_AT, TEAM,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync_container_stale_projection_helpers::{
    folder_plan_in, opened_with, rekeyed, rekeyed_for,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_principals::build_external_authority_json;
use super::executor_trust::fetch_and_verify_container_projection;
use super::mutations::{
    ContainerCreatePlan, ContainerShareRecipient, GroupPrincipalPolicyRef,
    rebase_container_writer_projection,
};
use super::principal_sync::PrincipalPolicySignerKey;
use super::projection_cache_stale_tests::document_in;
use super::projections_wire::HeldProjectionCitations;
use super::step_http::run_step_machine_blocking;
use super::step_repair::RepairDocumentAncestorsStep;
use super::step_repair_stale_tests::lane_of;
use super::verified_read::run_verified_read;

pub(super) const CLOCK: FixedClock = FixedClock(2_000);
/// Indexes into the states of the group: with Bob, and after his removal.
pub(super) const BEFORE: usize = 0;
pub(super) const AFTER: usize = 1;

pub(super) fn team_of(org: &mut Organization) -> GroupPrincipalPolicyRef {
    group_of(org, TEAM)
}

pub(super) fn group_of(org: &mut Organization, id: &str) -> GroupPrincipalPolicyRef {
    let hash = org.served_group(id)["currentState"]["stateHash"].clone();
    let summary = load_cached_group_policy(&mut org.storage, id, hash.as_str().unwrap()).unwrap();
    group_policy_ref(&summary)
}

/// The server's answer if `request` asks for a group or the organization.
pub(super) fn policy_answer(
    policies: &StringMap<Value>,
    request: &HttpRequest,
) -> Option<HttpResponse> {
    let (_, path) = request.url.split_once("/principals/")?;
    let (principal, _) = path.split_once("/policy")?;
    let (_, id) = principal.split_once('/')?;
    Some(json_resp(200, policies.get(id).unwrap()))
}

/// Alice's organization with a group that Bob and Carol are in.
fn organization_with_team() -> Organization {
    let mut org = Organization::new();
    let create = GroupCommitChange::Create {
        payload_ciphertext: "sealed-name".to_owned(),
    };
    for (step, change) in [
        ("create", create),
        ("add-bob", org.bob.addition()),
        ("add-carol", org.carol.addition()),
    ] {
        change_team(&mut org, step, &change);
    }
    org
}

fn change_team(org: &mut Organization, step: &str, change: &GroupCommitChange) {
    let commit = org.author(step, TEAM, change).unwrap();
    org.apply(&commit);
}

/// What the server answers about the groups and the organization.
fn policies_of(org: &mut Organization) -> StringMap<Value> {
    StringMap::from([
        (ORG.to_owned(), org.served("organization", ORG)),
        (ADMINS.to_owned(), org.served_group(ADMINS)),
        (TEAM.to_owned(), org.served_group(TEAM)),
    ])
}

/// Alice's organization with a group that Bob was in. Another device of hers has
/// removed him, and this one has not heard of it yet.
pub(super) struct Team {
    pub(super) here: Organization,
    pub(super) alice: UserActor,
    /// The group with Bob, and after his removal.
    pub(super) states: [GroupPrincipalPolicyRef; 2],
    pub(super) served: [StringMap<Value>; 2],
    /// The directory of the organization, which names each state.
    pub(super) directories: [Value; 2],
    /// The secret key of the group while Bob was in it.
    pub(super) bobs_group_key: Zeroizing<Vec<u8>>,
    /// The lane of this device, which has read the group with Bob in it.
    pub(super) lane: DefaultSyncLaneExecutor,
}

impl Team {
    pub(super) fn new() -> Self {
        let mut here = organization_with_team();
        let mut elsewhere = organization_with_team();
        change_team(&mut elsewhere, "remove-bob", &remove(BOB));

        let states = [team_of(&mut here), team_of(&mut elsewhere)];
        let served = [&mut here, &mut elsewhere].map(policies_of);
        let directories = [&mut here, &mut elsewhere].map(|org| org.served("organization", ORG));
        let summary =
            load_cached_group_policy(&mut here.storage, TEAM, &states[BEFORE].state_hash).unwrap();
        let (_, bobs_group_key) = opened_group_keys(&summary, &here.bob.caller_keys()).remove(0);
        let alice = here.alice.actor();
        let mut team = Self {
            lane: lane_of(&alice),
            here,
            alice,
            states,
            served,
            directories,
            bobs_group_key,
        };
        team.restart_lane();
        team.read_folder_shared_with(BEFORE, "ctr-before").unwrap();
        team
    }

    /// From now on the server has the group with these changes, without Bob's removal.
    pub(super) fn serve_instead(&mut self, changes: &[(&str, GroupCommitChange)]) {
        let mut other = organization_with_team();
        for (step, change) in changes {
            change_team(&mut other, step, change);
        }
        self.states[AFTER] = team_of(&mut other);
        self.served[AFTER] = policies_of(&mut other);
    }

    /// The lane as it is after the app was restarted.
    pub(super) fn restart_lane(&mut self) {
        self.lane = lane_of(&self.alice);
        self.lane.register_user_target(self.alice.target.clone());
    }

    pub(super) fn folder_shared_with(&self, state: usize, id: &str) -> Folder {
        let recipient = ContainerShareRecipient::Group {
            policy: &self.states[state],
            access_level: "write",
        };
        Folder::new(&self.alice, &recipient, id)
    }

    /// The lane reads a folder that cites the group's `state`.
    pub(super) fn read_folder_shared_with(
        &mut self,
        state: usize,
        id: &str,
    ) -> Result<(), SyncError> {
        let folder = self.folder_shared_with(state, id).current;
        let groups = &self.served[state];
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            policy_answer(groups, request)
                .unwrap_or_else(|| encode_container_query_response(&[&folder]))
        });
        fetch_and_verify_container_projection(
            &mut self.lane,
            &mut self.here.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &mut HeldProjectionCitations::default(),
            id,
            SIGNED_AT,
        )
        .map(drop)
    }

    /// The page reads the history of the group, which the lane does not hear of.
    pub(super) fn read_history_on_the_page(&mut self) {
        let answer = self.served[AFTER].get(TEAM).unwrap().clone();
        let summary = self.read_page("group", TEAM, |_| json_resp(200, &answer));
        assert_eq!(
            summary.unwrap().head.state_hash,
            self.states[AFTER].state_hash
        );
    }

    /// The page reads the directory. The server serves each of `states` in turn.
    /// Returns how many it was asked for.
    pub(super) fn read_directory_on_the_page(
        &mut self,
        states: &[usize],
    ) -> (usize, Result<(), SyncError>) {
        let directories = self.directories.clone();
        let mut asked = 0;
        let read = self.read_page("organization", ORG, |_| {
            asked += 1;
            json_resp(200, &directories[states[asked - 1]])
        });
        (asked, read.map(drop))
    }

    fn read_page(
        &mut self,
        principal_type: &str,
        principal_id: &str,
        answer: impl FnMut(&HttpRequest) -> HttpResponse,
    ) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
        let mut http = DynamicMockHttp::new(answer);
        run_verified_read(
            &mut self.page_read(principal_type, principal_id),
            &mut self.here.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            SIGNED_AT,
        )
    }

    pub(super) fn page_read(
        &self,
        principal_type: &str,
        principal_id: &str,
    ) -> PolicyHistoryReadStep {
        let admins = self.served[AFTER].get(ADMINS).unwrap();
        let author = &self.alice.author;
        PolicyHistoryReadStep::new(PolicyHistoryRead {
            organization_id: ORG.to_owned(),
            principal_type: principal_type.to_owned(),
            principal_id: principal_id.to_owned(),
            source: PolicyHistorySource::Principal {
                pinned_state_hash: None,
                stage_id: None,
            },
            signers: vec![PrincipalPolicySignerKey {
                user_id: ALICE.to_owned(),
                signing_key_fingerprint: author.signer_key_fingerprint(),
                signing_public_key: author.signer_public_key.clone(),
            }],
            external_authority: Some(build_external_authority_json(admins, ADMINS).unwrap()),
            expected_references: Vec::new(),
            now_epoch_ms: 2_000,
        })
    }

    /// How many container keys in `writes` open with the group key that Bob has.
    pub(super) fn opened_by_bob(&self, writes: &[RecordedRequest]) -> usize {
        let key = (
            self.bobs_group_key.as_slice(),
            self.states[BEFORE].key_fingerprint.as_str(),
        );
        opened_with(writes, &[key])
    }

    pub(super) fn verified_version(&mut self) -> Option<i64> {
        let found = get_principal_policy_checkpoint(&mut self.here.storage, "group", TEAM).unwrap();
        match found?.pin {
            PrincipalPolicyPin::Pinned { version, .. } => Some(version),
            PrincipalPolicyPin::OwnerOnly => None,
        }
    }

    /// Runs the lane's repair of `folder`. `answer` gets every write, and the
    /// server's groups are at `state`.
    pub(super) fn repair(
        &mut self,
        folder: &Value,
        state: usize,
        answer: impl FnMut(&Value) -> HttpResponse,
    ) -> Repaired {
        let document = self.document_in(folder);
        let groups = &self.served[state];
        let reads = |request: &HttpRequest| policy_answer(groups, request);
        let (lane, storage) = (&mut self.lane, &mut self.here.storage);
        repair_document_while(lane, storage, document, folder, reads, answer, |_, _| ())
    }

    /// The document in a state of a folder that [`Self::folder_shared_with`] made.
    pub(super) fn document_in(&self, folder: &Value) -> (String, Value) {
        let id = folder["containerId"].as_str().unwrap();
        let made = self.folder_shared_with(BEFORE, id);
        made.document_in(&self.alice, folder)
    }

    /// `folder` once another device has given it a new key, after Bob's removal.
    pub(super) fn renewed(&self, folder: &Value) -> Value {
        let groups = StringMap::from([(TEAM.to_owned(), self.states[AFTER].clone())]);
        rekeyed_for(folder, &self.alice, &groups)
    }
}

/// Runs `lane`'s repair of `folder`. `reads` answers a request for a user or a
/// group, and `answer` every write.
pub(super) fn repair(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    answer: impl FnMut(&Value) -> HttpResponse,
) -> Repaired {
    repair_while(lane, storage, folder, reads, answer, |_, _| ())
}

/// [`repair`], with `meanwhile` running before each of its steps.
pub(super) fn repair_while(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    answer: impl FnMut(&Value) -> HttpResponse,
    meanwhile: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
) -> Repaired {
    let document = json!({ "authorizingContainerPaths": [folder] });
    let document = ("doc-1".to_owned(), document);
    repair_document_while(lane, storage, document, folder, reads, answer, meanwhile)
}

/// [`repair_while`] for a document in `folder` that the server can be asked for.
pub(super) fn repair_document_while(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    (document_id, document): (String, Value),
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    mut answer: impl FnMut(&Value) -> HttpResponse,
    mut meanwhile: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
) -> Repaired {
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if let Some(found) = reads(request) {
            return found;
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
        answer(&serde_json::from_slice(&request.body).unwrap())
    });
    let mut step = RepairDocumentAncestorsStep::new(document_id, document.clone());
    let mut warmed = BTreeSet::new();
    let result = run_step_machine_blocking(
        lane,
        storage,
        &mut authed_mock_client(&mut http, &CLOCK),
        &PureRustBulkCrypto,
        &mut SplitMixRng(0xF0DE),
        &mut HeldProjectionCitations::default(),
        SIGNED_AT,
        |deps, incoming| {
            meanwhile(deps.storage, deps.exec);
            step.step(deps, incoming, &mut warmed)
        },
    );
    Repaired::new(http.requests, result.map(drop))
}

/// A folder that Alice shared.
pub(super) struct Folder {
    /// How it was made.
    made: ContainerCreatePlan,
    pub(super) current: Value,
    /// The folder once its parent has a new key, so that it needs one too.
    pub(super) needs_key: Value,
}

impl Folder {
    pub(super) fn new(
        alice: &UserActor,
        recipient: &ContainerShareRecipient<'_>,
        id: &str,
    ) -> Self {
        let parent = make_root_plan(&mut TestRng(5), ORG, &format!("{id}-parent"), alice);
        // Not the seed of `rekeyed_for`, which has to give the folder another key.
        let made = folder_plan_in(&mut SplitMixRng(8), &parent.writer_projection, id, alice);
        let folder = &made.writer_projection;
        let (current, _) =
            share_container_to(&mut SplitMixRng(7), folder, alice, recipient, SIGNED_AT);
        let parent = rekeyed(&parent.writer_projection, alice);
        Self {
            needs_key: rebase_container_writer_projection(&current, &parent).unwrap(),
            current,
            made,
        }
    }

    /// The document that was made with the folder, with the folder as `state` has it.
    pub(super) fn document_in(&self, alice: &UserActor, state: &Value) -> (String, Value) {
        document_in(alice, &self.made, state)
    }
}

pub(super) fn remove(user_id: &str) -> GroupCommitChange {
    GroupCommitChange::RemoveUser {
        user_id: user_id.to_owned(),
    }
}

/// Access to another folder, which makes no new key.
pub(super) fn grant() -> GroupCommitChange {
    GroupCommitChange::SetGrant(PrincipalGrantEntry {
        container_id: CONTAINER.to_owned(),
        access_level: "write".to_owned(),
    })
}

pub(super) fn stop(_: &Value) -> HttpResponse {
    json_resp(403, &json!({ "error": "kept what it was sent" }))
}

/// What became of a request for a new key or a share.
pub(super) struct Repaired {
    /// The requests for a user or a group.
    pub(super) reads: Vec<String>,
    pub(super) writes: Vec<RecordedRequest>,
    pub(super) result: Result<(), SyncError>,
}

impl Repaired {
    pub(super) fn new(requests: Vec<RecordedRequest>, result: Result<(), SyncError>) -> Self {
        let (writes, reads): (Vec<_>, Vec<_>) = requests
            .into_iter()
            .partition(|request| request.body.is_some());
        Self {
            reads: reads.into_iter().map(|read| read.url).collect(),
            writes: writes
                .into_iter()
                .filter(|write| !write.url.ends_with("/query"))
                .collect(),
            result,
        }
    }

    /// How often the server was asked for the group.
    pub(super) fn group_reads(&self) -> usize {
        let path = format!("/principals/group/{TEAM}/policy");
        self.reads.iter().filter(|url| url.contains(&path)).count()
    }

    /// The version of the group that each write cites.
    pub(super) fn cited(&self) -> Vec<u64> {
        let bodies = self.writes.iter().filter_map(|write| write.body.as_ref());
        bodies.filter_map(cited_version).collect()
    }
}

/// The version of the group that a request cites.
pub(super) fn cited_version(body: &Value) -> Option<u64> {
    // A new folder comes with its document.
    [body, &body["container"]]
        .into_iter()
        .find_map(|request| request["principalPolicyRefs"][0]["version"].as_u64())
}

/// The server's refusal of a request that cites an older state of the group.
pub(super) fn cites_an_older_group(head: &GroupPrincipalPolicyRef) -> HttpResponse {
    json_resp(
        409,
        &json!({
            "error": "a newer policy exists",
            "code": "principal_policy_stale",
            "principalHeads": [{
                "principalType": "group",
                "principalId": head.principal_id,
                "version": head.version,
                "keyEpoch": head.key_epoch,
                "keyFingerprint": head.key_fingerprint,
                "stateHash": head.state_hash,
            }],
        }),
    )
}
