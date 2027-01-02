//! A group that Bob was removed from elsewhere, and a server that a lane of this
//! device asks for a rekey.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, VerifiedPolicyAuthority,
    VerifiedPrincipalHistorySummary,
};
use crate::admin::policy_mutations::PrincipalGrantEntry;
use crate::admin::policy_snapshot::{
    group_policy_ref, load_cached_group_policy, opened_group_keys,
};
use crate::admin::tests::admin_group_commit_fixtures::{
    ADMINS, ALICE, BOB, CONTAINER, ORG, Organization, SIGNED_AT, TEAM,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    folder_plan_in, opened_with, rekeyed, rekeyed_for,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerCreatePlan, ContainerShareRecipient, GroupPrincipalPolicyRef, Ports, SyncLanePorts,
    rebase_container_writer_projection, share_container,
};
use crate::sync::proj::projection_cache_stale_tests::document_in;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_trust::{NoopRng, fetch_and_verify_container_projection};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::verified_read::run_verified_read;
use crate::sync::trust::organization_admins::{
    VerifiedPolicyBundleRef, build_external_authority_json,
};
use crate::sync::trust::principal_sync::PrincipalPolicySignerKey;

#[path = "step_recipient_refresh_repairs_fixture.rs"]
mod repairs;
#[path = "step_recipient_refresh_report_fixture.rs"]
mod report;

pub(in crate::sync) use self::repairs::{
    repair, repair_document_while, repair_held_folder, repair_while,
};
pub(in crate::sync) use self::report::{Repaired, cited_version, cites_an_older_group};

pub(in crate::sync) const CLOCK: FixedClock = FixedClock(2_000);
/// Indexes into the states of the group: with Bob, and after his removal.
pub(in crate::sync) const BEFORE: usize = 0;
pub(in crate::sync) const AFTER: usize = 1;

pub(in crate::sync) fn team_of(org: &mut Organization) -> GroupPrincipalPolicyRef {
    group_of(org, TEAM)
}

pub(in crate::sync) fn group_of(org: &mut Organization, id: &str) -> GroupPrincipalPolicyRef {
    let hash = org.served_group(id)["currentState"]["stateHash"].clone();
    let summary = load_cached_group_policy(&mut org.storage, id, hash.as_str().unwrap()).unwrap();
    group_policy_ref(&summary)
}

fn paginated_policy_response(policy: &Value, request: &HttpRequest) -> HttpResponse {
    let query = request.url.split_once('?').map_or("", |(_, q)| q);
    let after = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("afterVersion="))
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(0);
    let mut body = policy.clone();
    if let Some(prev) = body.get_mut("previousStates").and_then(Value::as_array_mut) {
        prev.retain(|entry| entry["state"]["version"].as_u64().unwrap_or(0) > after);
    }
    body["historyPage"] = serde_json::json!({
        "afterVersion": after,
        "nextAfterVersion": null,
    });
    json_resp(200, &body)
}

/// The server's answer if `request` asks for a group or the organization.
pub(in crate::sync) fn policy_answer(
    policies: &StringMap<Value>,
    request: &HttpRequest,
) -> Option<HttpResponse> {
    let (_, path) = request.url.split_once("/principals/")?;
    let (principal, _) = path.split_once("/policy")?;
    let (_, id) = principal.split_once('/')?;
    Some(paginated_policy_response(
        policies.get(id).unwrap(),
        request,
    ))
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
pub(crate) struct Team {
    pub(crate) here: Organization,
    pub(crate) alice: UserActor,
    /// The group with Bob, and after his removal.
    pub(in crate::sync) states: [GroupPrincipalPolicyRef; 2],
    pub(in crate::sync) served: [StringMap<Value>; 2],
    /// The directory of the organization, which names each state.
    pub(in crate::sync) directories: [Value; 2],
    /// The secret key of the group while Bob was in it.
    pub(in crate::sync) bobs_group_key: Zeroizing<Vec<u8>>,
    /// The lane of this device, which has read the group with Bob in it.
    pub(crate) lane: DefaultSyncLaneExecutor,
}

impl Team {
    pub(in crate::sync) fn new() -> Self {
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
    pub(in crate::sync) fn serve_instead(&mut self, changes: &[(&str, GroupCommitChange)]) {
        let mut other = organization_with_team();
        for (step, change) in changes {
            change_team(&mut other, step, change);
        }
        self.states[AFTER] = team_of(&mut other);
        self.served[AFTER] = policies_of(&mut other);
    }

    /// The lane as it is after the app was restarted.
    pub(in crate::sync) fn restart_lane(&mut self) {
        self.lane = lane_of(&self.alice);
        self.lane.register_user_target(self.alice.target.clone());
    }

    pub(in crate::sync) fn folder_shared_with(&self, state: usize, id: &str) -> Folder {
        let recipient = ContainerShareRecipient::Group {
            policy: &self.states[state],
            access_level: "write",
        };
        Folder::new(&self.alice, &recipient, id)
    }

    /// The lane reads a folder that cites the group's `state`.
    pub(in crate::sync) fn read_folder_shared_with(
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
    pub(in crate::sync) fn read_history_on_the_page(&mut self) {
        let answer = self.served[AFTER].get(TEAM).unwrap().clone();
        let summary = self.read_page("group", TEAM, |req| paginated_policy_response(&answer, req));
        assert_eq!(
            summary.unwrap().head.state_hash,
            self.states[AFTER].state_hash
        );
    }

    /// The page reads the directory. The server serves each of `states` in turn.
    /// Returns how many it was asked for.
    pub(in crate::sync) fn read_directory_on_the_page(
        &mut self,
        states: &[usize],
    ) -> (usize, Result<(), SyncError>) {
        let directories = self.directories.clone();
        let mut asked = 0;
        let read = self.read_page("organization", ORG, |req| {
            asked += 1;
            paginated_policy_response(&directories[states[asked - 1]], req)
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

    pub(in crate::sync) fn page_read(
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
            external_authority: Some(VerifiedPolicyAuthority::from_test_value(
                build_external_authority_json(
                    VerifiedPolicyBundleRef::from_verified_json(admins),
                    ADMINS,
                )
                .unwrap(),
            )),
            expected_references: Vec::new(),
            now_epoch_ms: 2_000,
        })
    }

    /// How many container keys in `writes` open with the group key that Bob has.
    pub(crate) fn opened_by_bob(&self, writes: &[RecordedRequest]) -> usize {
        let key = (
            self.bobs_group_key.as_slice(),
            self.states[BEFORE].key_fingerprint.as_str(),
        );
        opened_with(writes, &[key])
    }

    pub(in crate::sync) fn verified_version(&mut self) -> Option<i64> {
        let found = get_principal_policy_checkpoint(&mut self.here.storage, "group", TEAM).unwrap();
        match found?.pin {
            PrincipalPolicyPin::Pinned { version, .. } => Some(version),
            PrincipalPolicyPin::OwnerOnly => None,
        }
    }

    /// Runs the lane's repair of `folder`. `answer` gets every write, and the
    /// server's groups are at `state`.
    pub(in crate::sync) fn repair(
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
    pub(in crate::sync) fn document_in(&self, folder: &Value) -> (String, Value) {
        let id = folder["containerId"].as_str().unwrap();
        let made = self.folder_shared_with(BEFORE, id);
        made.document_in(&self.alice, folder)
    }

    /// `folder` once another device has given it a new key, after Bob's removal.
    pub(in crate::sync) fn renewed(&self, folder: &Value) -> Value {
        let groups = StringMap::from([(TEAM.to_owned(), self.states[AFTER].clone())]);
        rekeyed_for(folder, &self.alice, &groups)
    }
}

/// A folder that Alice shared.
pub(in crate::sync) struct Folder {
    /// How it was made.
    made: ContainerCreatePlan,
    pub(in crate::sync) current: Value,
    /// The folder once its parent has a new key, so that it needs one too.
    pub(in crate::sync) needs_key: Value,
}

impl Folder {
    pub(in crate::sync) fn new(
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
    pub(in crate::sync) fn document_in(&self, alice: &UserActor, state: &Value) -> (String, Value) {
        document_in(alice, &self.made, state)
    }
}

pub(in crate::sync) fn remove(user_id: &str) -> GroupCommitChange {
    GroupCommitChange::RemoveUser {
        user_id: user_id.to_owned(),
    }
}

/// Access to another folder, which makes no new key.
pub(in crate::sync) fn grant() -> GroupCommitChange {
    GroupCommitChange::SetGrant(PrincipalGrantEntry {
        container_id: CONTAINER.to_owned(),
        access_level: "write".to_owned(),
    })
}

pub(in crate::sync) fn stop(_: &Value) -> HttpResponse {
    json_resp(403, &json!({ "error": "kept what it was sent" }))
}

/// The lane reads `folders` in one request, the first as its target.
pub(in crate::sync) fn read_folders(
    lane: &mut DefaultSyncLaneExecutor,
    db: &mut NativeSqliteConnection,
    http: &mut impl HttpPort,
    folders: &[&Value],
) -> Result<(), SyncError> {
    let mut ids = folders
        .iter()
        .map(|it| it["containerId"].as_str().unwrap().to_owned());
    let mut step = FetchVerifiedProjectionStep::container_batch(ids.next().unwrap(), ids.collect());
    let mut warmed = StringSet::new();
    run_step_machine_blocking(
        lane,
        &mut SyncLanePorts::new(
            db,
            &mut authed_mock_client(http, &CLOCK),
            &PureRustBulkCrypto,
            &mut NoopRng,
            &mut HeldProjectionCitations::default(),
        ),
        SIGNED_AT,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    )
    .map(drop)
}

/// The page holds `folder` and shares it with `recipient`.
pub(in crate::sync) fn share_from_the_page(
    lane: &mut DefaultSyncLaneExecutor,
    db: &mut NativeSqliteConnection,
    http: &mut impl HttpPort,
    folder: &Value,
    recipient: &ContainerShareRecipient<'_>,
) -> Result<(), SyncError> {
    let mut ports: MutationPorts<'_, '_, Ports<_, _, _, _, _>> = MutationPorts {
        exec: lane,
        storage: db,
        client: &mut authed_mock_client(http, &CLOCK),
        crypto: &PureRustBulkCrypto,
        rng: &mut SplitMixRng(9),
        held: &mut HeldProjectionCitations::default(),
    };
    ports.retry_with_current(SIGNED_AT, |ports| {
        let ctx = ports.exec.mutation_context(SIGNED_AT);
        share_container(
            &mut SyncLanePorts::new(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                ports.held,
            ),
            folder["containerId"].as_str().unwrap(),
            folder.clone(),
            recipient,
            None,
            &ctx,
            &mut StringMap::new(),
        )
        .map(drop)
    })
}

#[path = "restored_group_tests.rs"]
mod restored_group_tests;
