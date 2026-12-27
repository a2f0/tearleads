#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! An organization that changes, and a server that answers for its signed
//! policy history.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, StoragePort};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::principal_policy::{
    get_current_principal_policy_bundle, save_current_principal_policy_bundle,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::group_commit::{AuthoredGroupCommit, GroupCommitChange};
use crate::admin::policy_history::{PolicyHistoryRead, PolicyHistorySource};
use crate::admin::policy_history_page_step::{PolicyHistoryPageRead, PolicyHistoryPageReadStep};
use crate::admin::policy_types::{PrincipalGrantEntry, parse_organization_authority_descriptor};
use crate::admin_group_commit_fixtures::{
    ADMINS, Authoring, CONTAINER, MEMBERS, ORG, Organization, SIGNED_AT, TEAM, request_of,
};
use crate::sync::SyncError;
use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};
use crate::test_support::{TempTestDir, open_chacha_db};

const ORIGIN: &str = "https://api.example.test";
/// A group beside Team.
pub(crate) const OTHER_TEAM: &str = "77777777-7777-4777-8777-777777777777";

/// An organization, and the directory that each of its versions signed.
pub(crate) struct World {
    pub(crate) org: Organization,
    directories: Vec<String>,
}

/// What only the newest state of a policy is served with.
type NewestParts = [(&'static str, Value); 2];

/// Everything the server would answer from.
pub(crate) struct Server {
    /// Every principal's entries, oldest first.
    pub(crate) histories: BTreeMap<String, Vec<Value>>,
    pub(crate) directories: Vec<String>,
    /// The payload and the envelopes of the organization's newest state.
    organization: NewestParts,
    /// The same of groups, by the hash of the state. It serves no others with them.
    groups: BTreeMap<String, NewestParts>,
    /// Paths it was asked for.
    pub(crate) asked: Vec<String>,
    /// Requests it answers before it stops.
    pub(crate) answers: usize,
    /// Start of the paths it refuses, because the reader has lost access.
    pub(crate) denied: Option<String>,
    /// The status of a refusal.
    pub(crate) denied_status: u16,
    /// The reason that it gives with a refusal, if it gives one.
    pub(crate) denied_code: Option<String>,
}

fn access_denied(status: u16, code: Option<String>) -> SyncError {
    SyncError::http_status(
        status,
        code,
        "Principal policy access denied".to_owned(),
        None,
        None,
    )
}

pub(crate) fn create() -> GroupCommitChange {
    GroupCommitChange::Create {
        payload_ciphertext: "team-payload".to_owned(),
    }
}

pub(crate) fn grant(access_level: &str) -> GroupCommitChange {
    GroupCommitChange::SetGrant(PrincipalGrantEntry {
        container_id: CONTAINER.to_owned(),
        access_level: access_level.to_owned(),
    })
}

impl World {
    pub(crate) fn new() -> Self {
        let org = Organization::registered();
        let directories = vec![directory_of(&org.first_directory)];
        Self { org, directories }
    }

    /// Team is created, Bob joins it, and it is granted a container.
    pub(crate) fn with_team() -> Self {
        let mut world = Self::new();
        let bob = world.org.bob.addition();
        for (step, change) in [("create", create()), ("add", bob), ("grant", grant("read"))] {
            world.commit(step, &change);
        }
        world
    }

    /// Bob becomes an admin, and creates Team.
    pub(crate) fn with_team_of_bob() -> Self {
        let mut world = Self::new();
        let bob = world.org.bob.addition();
        world.commit_to(ADMINS, "promote", &bob);
        let commit = world
            .org
            .author_as("create", TEAM, &create(), |org| Authoring {
                signer: &org.bob,
                caller_keys: org.bob.caller_keys(),
                ..org.alice_authors()
            });
        world.apply(&commit.unwrap());
        world
    }

    pub(crate) fn commit(&mut self, step: &str, change: &GroupCommitChange) {
        self.commit_to(TEAM, step, change);
    }

    pub(crate) fn commit_to(&mut self, group_id: &str, step: &str, change: &GroupCommitChange) {
        let commit = self.org.author(step, group_id, change).unwrap();
        self.apply(&commit);
    }

    fn apply(&mut self, commit: &AuthoredGroupCommit) {
        self.directories
            .push(directory_of(&request_of(commit)["organizationPolicy"]));
        self.org.apply(commit);
    }

    /// Team's grant changes, after Bob became an admin if `promoted`.
    pub(crate) fn move_on(&mut self, promoted: bool) {
        if promoted {
            let bob = self.org.bob.addition();
            self.commit_to(ADMINS, "promote", &bob);
        }
        self.commit("regrant", &grant("write"));
    }

    pub(crate) fn server(&mut self) -> Server {
        let mut histories = BTreeMap::new();
        for (kind, id) in [
            ("organization", ORG),
            ("group", ADMINS),
            ("group", MEMBERS),
            ("group", TEAM),
            ("group", OTHER_TEAM),
        ] {
            let held = get_current_principal_policy_bundle(&mut self.org.storage, kind, id);
            let Some(held) = held.unwrap() else {
                continue;
            };
            let json = |raw: &str| serde_json::from_str::<Value>(raw).unwrap();
            let mut entries: Vec<Value> = serde_json::from_str(&held.previous_states_json).unwrap();
            entries.push(json!({
                "state": json(&held.current_state_json),
                "projection": json(&held.current_projection_json),
                "grants": json(&held.current_grants_json),
            }));
            let _ = histories.insert(id.to_owned(), entries);
        }
        Server {
            histories,
            directories: self.directories.clone(),
            organization: self.newest_parts("organization", ORG),
            groups: BTreeMap::new(),
            asked: Vec::new(),
            answers: usize::MAX,
            denied: None,
            denied_status: 403,
            denied_code: None,
        }
    }

    fn newest_parts(&mut self, kind: &str, id: &str) -> NewestParts {
        let held = get_current_principal_policy_bundle(&mut self.org.storage, kind, id);
        let held = held.unwrap().unwrap();
        let json = |raw: &str| serde_json::from_str::<Value>(raw).unwrap();
        let state = json(&held.current_state_json);
        let envelopes = json!({
            "principalType": kind,
            "principalId": id,
            "epoch": state["keyEpoch"],
            "stateHash": state["stateHash"],
            "envelopes": json(&held.current_member_envelopes_json),
        });
        [
            ("currentPayload", json(&held.current_payload_json)),
            ("currentMemberEnvelopes", envelopes),
        ]
    }

    /// Has `server` serve the group's newest state so that a device can store it.
    pub(crate) fn serve_whole(&mut self, server: &mut Server, group_id: &str) {
        let parts = self.newest_parts("group", group_id);
        let _ = server.groups.insert(server.newest_hash(group_id), parts);
    }

    /// Stores a principal's newest policy on `device`, as sync does.
    pub(crate) fn copy_to<S: StoragePort>(&mut self, device: &mut S, kind: &str, id: &str) {
        let held = get_current_principal_policy_bundle(&mut self.org.storage, kind, id);
        let held = held.unwrap().unwrap();
        let state: Value = serde_json::from_str(&held.current_state_json).unwrap();
        let version = state["version"].as_i64().unwrap();
        let hash = &held.state_hash;
        let _ =
            advance_principal_policy_checkpoint(device, kind, id, ORG, version, hash, SIGNED_AT)
                .unwrap();
        let saved = save_current_principal_policy_bundle(device, &held, version, None, None, &[]);
        assert!(saved.unwrap());
    }

    pub(crate) fn read(&self, before_version: Option<u64>) -> PolicyHistoryPageRead {
        PolicyHistoryPageRead {
            history: PolicyHistoryRead {
                organization_id: ORG.to_owned(),
                principal_type: "organization".to_owned(),
                principal_id: ORG.to_owned(),
                source: PolicyHistorySource::Principal {
                    pinned_state_hash: Some(self.org.state_hash.clone()),
                    stage_id: None,
                },
                signers: vec![self.org.alice.signer_key()],
                external_authority: None,
                expected_references: Vec::new(),
                now_epoch_ms: 1_765_000_000_000,
            },
            before_version,
        }
    }

    /// A read of a group's own page, up to the state that `server` lists.
    pub(crate) fn group_read(&self, server: &Server, group_id: &str) -> PolicyHistoryPageRead {
        let mut read = self.read(None);
        read.history.principal_type = "group".to_owned();
        read.history.principal_id = group_id.to_owned();
        read.history.source = PolicyHistorySource::Principal {
            pinned_state_hash: Some(server.newest_hash(group_id)),
            stage_id: None,
        };
        read
    }
}

fn directory_of(policy: &Value) -> String {
    policy["encryptedPayload"]["ciphertext"]
        .as_str()
        .unwrap()
        .to_owned()
}

pub(crate) fn head_of(state: &Value) -> Value {
    let field = |key: &str| state[key].clone();
    json!({
        "principalType": field("principalType"),
        "principalId": field("principalId"),
        "version": field("version"),
        "keyEpoch": field("keyEpoch"),
        "stateHash": field("stateHash"),
        "keyFingerprint": field("keyFingerprint"),
    })
}

pub(crate) fn query<'a>(path: &'a str, name: &str) -> &'a str {
    path.split(['?', '&'])
        .find_map(|pair| pair.strip_prefix(name)?.strip_prefix('='))
        .unwrap()
}

impl Server {
    pub(crate) fn newest_hash(&self, id: &str) -> String {
        let state = &self.histories[id].last().unwrap()["state"];
        state["stateHash"].as_str().unwrap().to_owned()
    }

    /// Moves `device`'s checkpoint to the newest head of a principal, as sync does,
    /// without its history.
    pub(crate) fn sync_checkpoint<S: StoragePort>(&self, device: &mut S, id: &str) {
        let state = &self.histories[id].last().unwrap()["state"];
        let _ = advance_principal_policy_checkpoint(
            device,
            state["principalType"].as_str().unwrap(),
            id,
            ORG,
            state["version"].as_i64().unwrap(),
            state["stateHash"].as_str().unwrap(),
            SIGNED_AT,
        )
        .unwrap();
    }

    /// The history of the principal that has `state_hash`, up to it, after `after_version`.
    fn history_up_to(&self, state_hash: &str, after_version: usize) -> Result<Value, SyncError> {
        let Some((entries, end)) = self.histories.values().find_map(|entries| {
            let at = entries
                .iter()
                .position(|entry| entry["state"]["stateHash"] == state_hash)?;
            Some((entries, at))
        }) else {
            return Err(SyncError::http_status(
                404,
                None,
                "Principal policy state not found".to_owned(),
                None,
                None,
            ));
        };
        let head_version = end + 1;
        if after_version >= head_version {
            return Err(SyncError::http_status(
                400,
                None,
                "Invalid principal history cursor".to_owned(),
                None,
                None,
            ));
        }
        let current = &entries[end];
        let mut answer = json!({
            "currentState": current["state"],
            "currentProjection": current["projection"],
            "currentGrants": current["grants"],
            "previousStates": entries[after_version..end],
            "historyPage": { "afterVersion": after_version, "nextAfterVersion": null },
        });
        for (name, part) in self.groups.get(state_hash).into_iter().flatten() {
            answer[name] = part.clone();
        }
        Ok(answer)
    }

    fn directory_page(&self, path: &str) -> Value {
        let state_hash = query(path, "stateHash");
        let before: usize = query(path, "beforeVersion").parse().unwrap();
        let first = before.saturating_sub(33).max(1);
        let organization = &self.histories[ORG];
        let mut newest: BTreeMap<String, Value> = BTreeMap::new();
        let mut payloads = Vec::new();
        for version in first..before {
            let ciphertext = &self.directories[version - 1];
            let directory = parse_organization_authority_descriptor(ciphertext).unwrap();
            for head in directory.group_heads {
                let source = json!({ "head": head.to_json(), "grant": head.state_hash });
                let _ = newest.insert(head.principal_id, source);
            }
            payloads.push(json!({
                "reference": head_of(&organization[version - 1]["state"]),
                "payload": { "ciphertext": ciphertext },
            }));
        }
        let head = organization
            .iter()
            .find(|entry| entry["state"]["stateHash"] == state_hash)
            .unwrap();
        json!({
            "organizationId": ORG,
            "stateHash": state_hash,
            "beforeVersion": before,
            "nextBeforeVersion": (first > 1).then_some(first + 1),
            "evidence": {
                "organization": { "head": head_of(&head["state"]), "grant": state_hash },
                "organizationPayloads": payloads,
                "groups": newest.into_values().collect::<Vec<_>>(),
            },
        })
    }

    /// Whether the newest directory no longer names a group.
    fn is_deleted(&self, group_id: &str) -> bool {
        let newest = self.directories.last().unwrap();
        let directory = parse_organization_authority_descriptor(newest).unwrap();
        !directory
            .group_heads
            .iter()
            .any(|head| head.principal_id == group_id)
    }

    fn answer(&mut self, path: &str) -> Result<Value, SyncError> {
        self.asked.push(path.to_owned());
        if self.asked.len() > self.answers {
            return Err(PortError::Network("connection lost".to_owned()).into());
        }
        if let Some(group) = path.strip_prefix("/principals/group/")
            && self.is_deleted(group.split('/').next().unwrap())
        {
            return Err(access_denied(self.denied_status, self.denied_code.clone()));
        }
        if self
            .denied
            .as_ref()
            .is_some_and(|start| path.starts_with(start))
        {
            return Err(access_denied(self.denied_status, self.denied_code.clone()));
        }
        let after_version = path
            .split(['?', '&'])
            .find_map(|pair| pair.strip_prefix("afterVersion="))
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        if path.starts_with("/organizations/") {
            Ok(self.directory_page(path))
        } else if path.starts_with("/principals/history") {
            self.history_up_to(query(path, "grant"), after_version)
        } else if path.contains("?stateHash=") {
            self.history_up_to(query(path, "stateHash"), after_version)
        } else {
            // Only the organization's newest policy is asked for without a hash.
            assert_eq!(path, format!("/principals/organization/{ORG}/policy"));
            let mut answer = self.history_up_to(&self.newest_hash(ORG), 0)?;
            for (name, part) in &self.organization {
                answer[name] = part.clone();
            }
            Ok(answer)
        }
    }

    pub(crate) fn read<S: StoragePort>(
        &mut self,
        device: &mut S,
        read: PolicyHistoryPageRead,
    ) -> Result<Value, SyncError> {
        self.read_with(device, read, |_| {})
    }

    /// Reads a page. While the first answer about `group_id` is on its way, the
    /// organization moves on to what `newer` serves, and `sync` stores it.
    pub(crate) fn read_while<S: StoragePort>(
        &mut self,
        device: &mut S,
        read: PolicyHistoryPageRead,
        group_id: &str,
        newer: Self,
        sync: impl FnOnce(&mut S),
    ) -> Result<Value, SyncError> {
        let mut step = PolicyHistoryPageReadStep::new(read);
        let (mut incoming, mut meanwhile) = (None, Some((newer, sync)));
        loop {
            match step.step(device, ORIGIN, SIGNED_AT, incoming.take())? {
                VerifiedReadProgress::Done(page) => return Ok(page),
                VerifiedReadProgress::Get(path) => {
                    let body = self.answer(&path)?;
                    if body["currentState"]["principalId"] == group_id
                        && let Some((newer, sync)) = meanwhile.take()
                    {
                        *self = newer;
                        sync(device);
                    }
                    incoming = Some(Ok(body));
                }
            }
        }
    }

    /// Reads a page, with `alter` applied to each directory page on the way.
    pub(crate) fn read_with<S: StoragePort>(
        &mut self,
        device: &mut S,
        read: PolicyHistoryPageRead,
        alter: impl Fn(&mut Value),
    ) -> Result<Value, SyncError> {
        let mut step = PolicyHistoryPageReadStep::new(read);
        let mut incoming = None;
        loop {
            match step.step(device, ORIGIN, SIGNED_AT, incoming.take())? {
                VerifiedReadProgress::Done(page) => return Ok(page),
                VerifiedReadProgress::Get(path) => {
                    let mut body = self.answer(&path);
                    if let Ok(body) = &mut body
                        && body.get("evidence").is_some()
                    {
                        alter(body);
                    }
                    incoming = Some(body);
                }
            }
        }
    }
}

/// A device that holds nothing of the organization yet.
pub(crate) fn new_device(dir: &TempTestDir) -> NativeSqliteConnection {
    open_chacha_db(dir, "device.db", 9)
}
