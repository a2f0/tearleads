//! A shared organization on a server in memory, for the rotation of its groups.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use super::admin_personal_org_rotation_fixtures::{
    StatefulPersonalOrgHttp, StoredPolicy, stored_policy,
};
pub(crate) use super::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, MEMBER_GRP, NOW_ISO, ORG_ID, ORIGIN,
};
use super::admin_roster_vouching_fixtures::{RosterDevice, RosterUser, add_member, init_group};
use super::admin_shared_org_rotation_direct_fixtures::rekeyed_folder;
use super::admin_shared_org_rotation_history_fixtures::{
    NewestStates, STATES_PER_PAGE, member_states, one_page_of, organization_states,
};
use crate::admin::http::AdminHttpClient;
use crate::admin::member_key_look::UnfinishedKeyLook;
use crate::admin::personal_org_rotation::{
    OrgRotationContext, PersonalOrgRotationActor, RotationPorts,
};
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::admin::shared_org_rotation::{
    KeyLookState, SharedOrgRotationOutcome, rotate_stale_shared_org_groups,
};
use crate::admin::shared_org_rotation_refusals::KeyRefusal;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::SessionContext;
use crate::sync::ids::OrganizationId;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{FixedClock, TestRng};

pub(crate) const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
pub(crate) const NOW_MS: u64 = 1_775_100_000_000;

const STALE: &str = "Principal policy state is stale";
const FOLDER_QUERY: &str = "/containers/writer-projections/query";

/// What becomes of a rotation that the server gets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CommitFate {
    /// Another administrator had rotated the same group just before.
    LosesRace,
    /// The server refuses it and has nothing newer to show.
    IsRefused,
    /// The server does not allow it.
    IsForbidden,
    /// The server takes it, but its answer does not arrive.
    AnswerIsLost,
}

/// Why a request gets no usable answer.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Failure {
    Status(u16),
    NoConnection,
    /// The answer breaks off.
    IsCutOff,
}

/// Answers for one organization, and takes new states of its groups.
pub(crate) struct SharedOrgHttp {
    pub(crate) users: BTreeMap<String, (Value, Value)>,
    /// Device lists that are shown once, before the ones in `users`.
    pub(crate) shown_first: BTreeMap<String, Value>,
    /// States by principal id, oldest first.
    pub(crate) policies: BTreeMap<String, Vec<StoredPolicy>>,
    /// The folders that `Members` may read, by id.
    pub(crate) folders: Vec<Value>,
    /// Deletion proofs for folders that are no longer live.
    pub(crate) deletions: Vec<Value>,
    /// Paths that fail, how, and how many times they still do.
    failures: Vec<(String, Failure, usize)>,
    pub(crate) requests: Vec<String>,
    /// The groups that got a new key, in order.
    pub(crate) rotated: Vec<String>,
    /// The folders that got a new key by themselves, in order.
    pub(crate) renewed_folders: Vec<String>,
    /// For the next rotations; the ones after them succeed.
    pub(crate) fates: Vec<CommitFate>,
    last_commit: Option<(Value, Value)>,
    /// After its first answer about the organization, the server hides the
    /// newest state of everything.
    pub(crate) shows_old_lists: bool,
    /// States returned per history page (defaults to [`STATES_PER_PAGE`]).
    pub(crate) states_per_page: usize,
}

impl SharedOrgHttp {
    pub(crate) fn show_user(&mut self, user: &RosterUser) {
        let chain = json!({ "head": user.device_head, "links": user.device_links });
        let _ = self
            .users
            .insert(user.user_id.to_owned(), (user.identity_response(), chain));
    }

    /// Shows the device list of `user` once, then the one it shows now.
    pub(crate) fn show_list_first(&mut self, user: &RosterUser) {
        let chain = json!({ "head": user.device_head, "links": user.device_links });
        let _ = self.shown_first.insert(user.user_id.to_owned(), chain);
    }

    pub(crate) fn fail(&mut self, path: &str, failure: Failure, times: usize) {
        self.failures.push((path.to_owned(), failure, times));
    }

    /// How often the device chain of `user_id` was read.
    pub(crate) fn chain_reads(&self, user_id: &str) -> usize {
        let path = format!("/auth/device-states/{user_id}");
        let is_read = |request: &&String| request.split('?').next() == Some(path.as_str());
        self.requests.iter().filter(is_read).count()
    }

    pub(crate) fn folder_reads(&self) -> usize {
        let is_read = |request: &&String| request.as_str() == FOLDER_QUERY;
        self.requests.iter().filter(is_read).count()
    }

    /// The key epoch that the newest state of `group_id` wraps for `user_id`.
    pub(crate) fn wrapped_epoch(&self, group_id: &str, user_id: &str) -> u64 {
        let envelopes = &self.policies[group_id].last().unwrap().4;
        envelopes
            .as_array()
            .unwrap()
            .iter()
            .find(|envelope| envelope["userId"] == user_id)
            .unwrap()["userKeyEpoch"]
            .as_u64()
            .unwrap()
    }

    fn policy(&self, kind: &str, id: &str, query: &str) -> Option<Value> {
        let states = self.policies.get(id)?;
        let organization = format!("/principals/organization/{ORG_ID}/policy");
        let members = format!("/principals/group/{MEMBER_GRP}/policy");
        let is_organization = |request: &&String| request.starts_with(&organization);
        let is_members = |request: &&String| request.starts_with(&members);
        if self.shows_old_lists
            && (self.requests.iter().filter(is_organization).count() > 1
                || self.requests.iter().filter(is_members).count() > 1)
        {
            let shown = &states[..states.len() - 1];
            let page = StatefulPersonalOrgHttp::policy_page(kind, id, shown);
            return Some(one_page_of(page, query, self.states_per_page));
        }
        let named = query
            .split('&')
            .find_map(|part| part.strip_prefix("stateHash="));
        let end = match named {
            Some(hash) => {
                states
                    .iter()
                    .position(|entry| entry.0["stateHash"] == hash)?
                    + 1
            }
            None => states.len(),
        };
        let page = StatefulPersonalOrgHttp::policy_page(kind, id, &states[..end]);
        Some(one_page_of(page, query, self.states_per_page))
    }

    fn envelopes(&self, id: &str, query: &str) -> Option<Value> {
        let hash = query.strip_prefix("stateHash=")?;
        let entry = self
            .policies
            .get(id)?
            .iter()
            .find(|entry| entry.0["stateHash"] == hash)?;
        Some(json!({
            "principalType": "group",
            "principalId": id,
            "epoch": entry.0["keyEpoch"],
            "stateHash": hash,
            "envelopes": entry.4,
        }))
    }

    fn read(&self, path: &str, query: &str) -> Option<Value> {
        let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        match parts.as_slice() {
            ["auth", "user-identity", id] => self.users.get(*id).map(|user| user.0.clone()),
            ["auth", "device-states", id] => self.users.get(*id).map(|user| user.1.clone()),
            ["principals", kind, id, "policy"] => self.policy(kind, id, query),
            ["principals", "group", id, "policy", "member-envelopes"] => self.envelopes(id, query),
            _ => None,
        }
    }

    fn commit(&mut self, group_id: &str, body: Value) -> HttpResponse {
        if let Some((_, answer)) = self.last_commit.as_ref().filter(|(sent, _)| *sent == body) {
            return json_resp(200, answer);
        }
        let refused_with = match self.fates.first() {
            Some(CommitFate::IsRefused) => Some(409),
            Some(CommitFate::IsForbidden) => Some(403),
            _ => None,
        };
        if let Some(status) = refused_with {
            let _ = self.fates.remove(0);
            return json_resp(status, &json!({ "error": STALE }));
        }
        let mut append = |id: &str, request: &Value| {
            let history = self.policies.get_mut(id).unwrap();
            StatefulPersonalOrgHttp::append_committed_policy(history, request)
        };
        let group = append(group_id, &body["groupPolicy"]);
        let organization = append(ORG_ID, &body["organizationPolicy"]);
        self.rotated.push(group_id.to_owned());
        let answer = json!({ "groupPolicy": group, "organizationPolicy": organization });
        let fate = (!self.fates.is_empty()).then(|| self.fates.remove(0));
        if fate != Some(CommitFate::LosesRace) {
            self.last_commit = Some((body, answer.clone()));
        }
        match fate {
            Some(CommitFate::LosesRace) => json_resp(409, &json!({ "error": STALE })),
            Some(CommitFate::AnswerIsLost) => json_resp(503, &json!({ "error": "not now" })),
            _ => json_resp(200, &answer),
        }
    }
}

impl HttpPort for SharedOrgHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let target = request.url.strip_prefix(ORIGIN).unwrap_or(&request.url);
        self.requests.push(target.to_owned());
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        if let Some((_, failure, times)) = self
            .failures
            .iter_mut()
            .find(|(failing, _, times)| failing == path && *times > 0)
        {
            *times -= 1;
            return match *failure {
                Failure::Status(status) => Ok(json_resp(status, &json!({ "error": "not now" }))),
                Failure::NoConnection => Err(PortError::Network("no connection".to_owned())),
                Failure::IsCutOff => {
                    let mut answer = json_resp(200, &json!({ "links": [] }));
                    let _ = answer.body.pop();
                    Ok(answer)
                }
            };
        }
        if let Some(user_id) = path.strip_prefix("/auth/device-states/")
            && let Some(first) = self.shown_first.remove(user_id)
        {
            return Ok(json_resp(200, &first));
        }
        if path == FOLDER_QUERY {
            return Ok(self.show_folders(&request.body));
        }
        if let Some(folder_id) = rekeyed_folder(path) {
            return Ok(self.rekey_folder(folder_id, &request.body));
        }
        if request.method == HttpMethod::Put {
            let group_id = path
                .strip_prefix(&format!("/organizations/{ORG_ID}/groups/"))
                .and_then(|rest| rest.strip_suffix("/policy-commit"))
                .expect("only groups are changed");
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            return Ok(self.commit(group_id, body));
        }
        Ok(self.read(path, query).map_or_else(
            || json_resp(404, &json!({ "error": format!("no answer for {target}") })),
            |body| json_resp(200, &body),
        ))
    }
}

/// Alice founded the organization with her root key. Bob is an administrator
/// too, and everyone in `members` is a member.
pub(crate) struct SharedOrg {
    pub(crate) http: SharedOrgHttp,
    pub(crate) alice: RosterUser,
    pub(crate) bob: RosterUser,
    /// The install that rotates. It has pinned Alice and the members.
    pub(crate) bob_device: RosterDevice,
    alice_device: RosterDevice,
    pub(crate) look: UnfinishedKeyLook,
    pub(crate) now_ms: u64,
    /// As the organization was founded, or [`SharedOrg::renew_members_key`] left it.
    pub(crate) newest: NewestStates,
}

/// A user other than the two administrators, and how Bob's install knows them.
pub(crate) struct Member<'a> {
    pub(crate) user: &'a RosterUser,
    pub(crate) pin: Option<IdentityPinProvenance>,
}

/// Whose root keys Bob's install has pinned as Alice's.
pub(crate) enum FounderPin {
    Hers(IdentityPinProvenance),
    Of(Box<RosterUser>),
    Nobody,
}

impl SharedOrg {
    pub(crate) fn create(rng: &mut TestRng, members: &[Member<'_>]) -> Self {
        Self::create_trusting(rng, members, &FounderPin::Hers(IdentityPinProvenance::Link))
    }

    pub(crate) fn create_trusting(
        rng: &mut TestRng,
        members: &[Member<'_>],
        founder_pin: &FounderPin,
    ) -> Self {
        let (alice, alice_device) = RosterUser::create_with_device(rng, ALICE);
        let (bob, mut bob_device) = RosterUser::create_with_device(rng, BOB);
        let founder = alice.root_signer();

        let first_admins = init_group(rng, &founder, ADMIN_GRP, &alice);
        let admins = add_member(
            rng,
            &founder,
            &first_admins,
            &[(&alice, "admin")],
            (&bob, "admin"),
            &alice.enc_sk,
        );
        let added: Vec<&RosterUser> = std::iter::once(&bob)
            .chain(members.iter().map(|member| member.user))
            .collect();
        let member_states = member_states(rng, &alice, &added);
        let organization = organization_states(
            rng,
            &alice,
            &bob,
            [&first_admins.head, &member_states[0].head],
            &[
                admins.head.clone(),
                member_states.last().unwrap().head.clone(),
            ],
        );

        let mut http = SharedOrgHttp {
            users: BTreeMap::new(),
            shown_first: BTreeMap::new(),
            policies: BTreeMap::new(),
            folders: Vec::new(),
            deletions: Vec::new(),
            failures: Vec::new(),
            requests: Vec::new(),
            rotated: Vec::new(),
            renewed_folders: Vec::new(),
            fates: Vec::new(),
            last_commit: None,
            shows_old_lists: false,
            states_per_page: STATES_PER_PAGE,
        };
        let stored = |states: &[SignedPrincipalPolicyOutput]| -> Vec<StoredPolicy> {
            states.iter().map(stored_policy).collect()
        };
        let _ = http
            .policies
            .insert(ORG_ID.to_owned(), stored(&organization));
        let newest_admins = admins.head.clone();
        let _ = http
            .policies
            .insert(ADMIN_GRP.to_owned(), stored(&[first_admins, admins]));
        let _ = http
            .policies
            .insert(MEMBER_GRP.to_owned(), stored(&member_states));
        let [_, newest_organization] = organization;
        let newest = NewestStates {
            others: Vec::new(),
            admins: newest_admins,
            members: member_states.into_iter().next_back().unwrap(),
            organization: newest_organization,
        };
        let founder = match founder_pin {
            FounderPin::Hers(provenance) => Some(alice.pin(*provenance)),
            FounderPin::Of(other) => Some(other.pin(IdentityPinProvenance::Link)),
            FounderPin::Nobody => None,
        };
        let others = members
            .iter()
            .filter_map(|member| Some(member.user.pin(member.pin?)));
        for pin in founder.into_iter().chain(others) {
            let _ = upsert_trusted_user_identity_pin(&mut bob_device.db, &pin).unwrap();
        }
        for user in [&alice, &bob]
            .into_iter()
            .chain(members.iter().map(|member| member.user))
        {
            http.show_user(user);
        }
        Self {
            http,
            alice,
            bob,
            bob_device,
            alice_device,
            look: UnfinishedKeyLook::default(),
            now_ms: NOW_MS,
            newest,
        }
    }

    /// Alice removes a device, which makes both groups outdated.
    pub(crate) fn renew_founders_key(&mut self, rng: &mut TestRng) {
        self.alice.renew_key(rng, &mut self.alice_device);
        self.http.show_user(&self.alice);
    }

    /// Runs of Bob's install until there is nothing left to do. No group is refused.
    pub(crate) fn rotate_all(&mut self, rng: &mut TestRng) -> Vec<String> {
        let (rotated, refusals) = self.rotate_what_is_possible(rng);
        assert!(refusals.is_empty(), "{refusals:?}");
        rotated
    }

    /// Runs until only refused groups are left. Returns the others, and the refusals.
    pub(crate) fn rotate_what_is_possible(
        &mut self,
        rng: &mut TestRng,
    ) -> (Vec<String>, Vec<KeyRefusal>) {
        let mut rotated = Vec::new();
        for _ in 0..64 {
            let outcome = self.rotate(rng).unwrap();
            rotated.extend(outcome.rotated_group_ids);
            match outcome.state {
                KeyLookState::Unfinished => {}
                KeyLookState::Finished => return (rotated, Vec::new()),
                KeyLookState::Refused(refusals) => return (rotated, refusals),
            }
        }
        panic!("rotation did not settle after 64 runs");
    }

    /// One run of Bob's install. A run that fails leaves the look as it was.
    pub(crate) fn rotate(
        &mut self,
        rng: &mut TestRng,
    ) -> Result<SharedOrgRotationOutcome, SyncError> {
        let clock = FixedClock(self.now_ms);
        let mut client = AdminHttpClient::new(ORIGIN, &mut self.http, &clock).unwrap();
        client
            .set_session(SessionContext {
                user_id: BOB.to_owned(),
                token: "tok".to_owned(),
                issued_at_ms: clock.0,
                login_ws_ticket: None,
            })
            .unwrap();
        let mut user_keys = StringMap::new();
        let _ = user_keys.insert(
            hex_lower(&sha256_bytes(&self.bob.enc_pk)),
            Zeroizing::new(self.bob.enc_sk.clone()),
        );
        let signer_device_id = self.bob.device_signer_id();
        let mut look = self.look.clone();
        let mut held = HeldProjectionCitations::default();
        let actor = PersonalOrgRotationActor {
            user_id: BOB,
            root_signing_public_key: &self.bob.root.signing_public_key,
            root_recovery_public_key: &self.bob.root.recovery_public_key,
            signer_device_id: &signer_device_id,
            device_id: Some(&self.bob.device_id),
            signer_signing_public_key: &self.bob.device_sig_pk,
            signer_signing_secret_key: &self.bob.device_sig_sk,
            user_secret_keys_by_fingerprint: user_keys,
        };
        let mut ports = RotationPorts {
            storage: &mut self.bob_device.db,
            client: &mut client,
            crypto: &PureRustBulkCrypto,
            rng,
            held: &mut held,
        };
        let outcome = rotate_stale_shared_org_groups(
            &mut ports,
            &mut look,
            &OrgRotationContext {
                actor: &actor,
                organization_id: OrganizationId::new(ORG_ID),
                now_ms: self.now_ms,
                now_iso: NOW_ISO,
            },
        )?;
        self.look = look;
        Ok(outcome)
    }
}
