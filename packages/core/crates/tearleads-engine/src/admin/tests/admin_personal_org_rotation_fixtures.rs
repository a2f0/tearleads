#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};

use super::admin_personal_org_rotation_tests::{
    DeviceActorMaterial, build_user_keys_map, remove_device,
};
use super::admin_policy_history_tests::wire_state;
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, RootKeyMaterial, enroll_user_device,
};
use crate::auth::tests::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_test_helpers::{UserActor, ack_from_mutation_request};
use crate::sync::tests::sync_folder_deletion_helpers::encode_deletions;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) const ORIGIN: &str = "https://api.tearleads.test";
pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const ADMIN_GRP: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const MEMBER_GRP: &str = "33333333-3333-4333-8333-333333333333";
pub(crate) const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(crate) const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";
pub(crate) const NOW_MS: u64 = 1_775_100_000_000;

/// One state of a policy as the server keeps it: the state, its projection,
/// grants, payload and member envelopes.
pub(crate) type StoredPolicy = (Value, Value, Value, Value, Value);

pub(crate) fn stored_policy(out: &SignedPrincipalPolicyOutput) -> StoredPolicy {
    (
        wire_state(out),
        out.request_json["projection"].clone(),
        out.request_json["grants"].clone(),
        out.request_json["encryptedPayload"].clone(),
        out.request_json["memberEnvelopes"].clone(),
    )
}

pub(crate) struct StatefulPersonalOrgHttp {
    pub(crate) chain: StatefulDeviceChainHttp,
    pub(crate) org_entries: Vec<StoredPolicy>,
    pub(crate) admins_entries: Vec<StoredPolicy>,
    pub(crate) members_entries: Vec<StoredPolicy>,
    /// The status that every commit fails with.
    pub(crate) commit_failure: Option<u16>,
    /// The statuses that the next commits fail with; the ones after them succeed.
    pub(crate) refusals: Vec<u16>,
    /// Coded `(status, code)` refusals returned on the next `POST .../carried-rekey-stages` calls.
    pub(crate) stage_create_refusals: Vec<(u16, String)>,
    /// Extra containers served by `/containers/writer-projections/query`.
    pub(crate) extra_containers: BTreeMap<String, Value>,
    /// Descendant IDs returned in `409 container_descendant_rekeys_required` when absent.
    pub(crate) require_carried_ids: Vec<String>,
    /// Coded `(status, code)` refusals returned on the next `PUT .../chunks` calls.
    pub(crate) stage_chunk_refusals: Vec<(u16, String)>,
    pub(crate) stage_creates: usize,
    pub(crate) stage_chunk_puts: usize,
    staged_mutations: Vec<Value>,
    pub(crate) commit_count: usize,
    pub(crate) auth_fetches: usize,
    /// What the server answers when it is asked for a container. It says that the
    /// container was deleted if this is null.
    pub(crate) container: Value,
    /// The proof that it was, if there is one.
    pub(crate) deletion: Value,
    /// Optional newer device chain installed when a container query arrives,
    /// modeling another device advancing the chain mid-rotation.
    pub(crate) next_chain: Option<StatefulDeviceChainHttp>,
}

impl StatefulPersonalOrgHttp {
    pub(crate) fn from_initial(
        chain: StatefulDeviceChainHttp,
        org: &SignedPrincipalPolicyOutput,
        admins: &SignedPrincipalPolicyOutput,
        members: &SignedPrincipalPolicyOutput,
    ) -> Self {
        Self {
            chain,
            org_entries: vec![stored_policy(org)],
            admins_entries: vec![stored_policy(admins)],
            members_entries: vec![stored_policy(members)],
            commit_failure: None,
            refusals: Vec::new(),
            stage_create_refusals: Vec::new(),
            extra_containers: BTreeMap::new(),
            require_carried_ids: Vec::new(),
            stage_chunk_refusals: Vec::new(),
            stage_creates: 0,
            stage_chunk_puts: 0,
            staged_mutations: Vec::new(),
            commit_count: 0,
            auth_fetches: 0,
            container: Value::Null,
            deletion: Value::Null,
            next_chain: None,
        }
    }

    pub(crate) fn policy_page(
        principal_type: &str,
        principal_id: &str,
        list: &[StoredPolicy],
    ) -> Value {
        Self::policy_page_after(principal_type, principal_id, list, 0)
    }

    pub(crate) fn policy_page_after(
        principal_type: &str,
        principal_id: &str,
        list: &[StoredPolicy],
        after_version: u64,
    ) -> Value {
        let latest = list.last().unwrap();
        let prev_entries: Vec<Value> = list[..list.len() - 1]
            .iter()
            .filter(|(st, _, _, _, _)| st["version"].as_u64().unwrap_or(0) > after_version)
            .map(|(st, proj, grants, _, _)| {
                json!({ "state": st, "projection": proj, "grants": grants })
            })
            .collect();
        json!({
            "principalType": principal_type,
            "principalId": principal_id,
            "currentState": latest.0,
            "currentProjection": latest.1,
            "currentGrants": latest.2,
            "currentPayload": latest.3,
            "currentMemberEnvelopes": {
                "principalType": principal_type,
                "principalId": principal_id,
                "epoch": latest.0["keyEpoch"],
                "stateHash": latest.0["stateHash"],
                "envelopes": latest.4,
            },
            "previousStates": prev_entries,
            "historyPage": {
                "afterVersion": after_version,
                "nextAfterVersion": null,
            },
        })
    }

    pub(crate) fn append_committed_policy(list: &mut Vec<StoredPolicy>, req_pol: &Value) -> Value {
        let mut st = req_pol["state"].clone();
        let head = crate::admin::policy_mutations::compute_authored_policy_head(req_pol).unwrap();
        st.as_object_mut().unwrap().insert(
            "stateHash".to_owned(),
            Value::String(head.state_hash.clone()),
        );
        list.push((
            st.clone(),
            req_pol["projection"].clone(),
            req_pol["grants"].clone(),
            req_pol["encryptedPayload"].clone(),
            req_pol["memberEnvelopes"].clone(),
        ));
        json!({
            "head": head.to_json(),
            "currentState": st,
            "createdAt": NOW_ISO,
            "containerMutations": [],
        })
    }

    fn handle_stage_request(&mut self, request: &HttpRequest, base: &str) -> Option<HttpResponse> {
        if request.method == HttpMethod::Post && base == "/containers/carried-rekey-stages" {
            self.stage_creates += 1;
            self.staged_mutations.clear();
            if !self.stage_create_refusals.is_empty() {
                let (status, code) = self.stage_create_refusals.remove(0);
                return Some(json_resp(
                    status,
                    &json!({ "code": code, "error": "stage create refusal" }),
                ));
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let ids = body["expectedContainerIds"].clone();
            return Some(json_resp(
                201,
                &json!({
                    "stageId": "stage-pers-rot-1",
                    "expectedContainerIds": ids,
                    "stagedContainerIds": [],
                    "missingContainerIds": ids,
                    "staleContainerIds": [],
                    "expiresAt": "2026-12-28T20:15:00.000Z"
                }),
            ));
        }
        if request.method == HttpMethod::Put
            && base.starts_with("/containers/carried-rekey-stages/")
            && base.ends_with("/chunks")
        {
            self.stage_chunk_puts += 1;
            if !self.stage_chunk_refusals.is_empty() {
                let (status, code) = self.stage_chunk_refusals.remove(0);
                return Some(json_resp(
                    status,
                    &json!({ "code": code, "error": "stage chunk refusal" }),
                ));
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            for entry in body["entries"].as_array().unwrap() {
                self.staged_mutations.push(entry["request"].clone());
            }
            return Some(json_resp(
                200,
                &json!({
                    "stageId": "stage-pers-rot-1",
                    "expectedContainerIds": [],
                    "stagedContainerIds": [],
                    "missingContainerIds": [],
                    "staleContainerIds": [],
                    "expiresAt": "2026-12-28T20:15:00.000Z"
                }),
            ));
        }
        if request.method == HttpMethod::Delete
            && base.starts_with("/containers/carried-rekey-stages/")
        {
            return Some(json_resp(204, &Value::Null));
        }
        None
    }

    fn handle_policy_commit(&mut self, request: &HttpRequest, base: &str) -> HttpResponse {
        let refusal = (!self.refusals.is_empty()).then(|| self.refusals.remove(0));
        if let Some(status) = refusal.filter(|&s| s != 200).or(self.commit_failure) {
            return json_resp(status, &json!({ "error": "not committed" }));
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        if base.contains(ADMIN_GRP)
            && !self.require_carried_ids.is_empty()
            && body["groupPolicy"].get("carriedRekeyStageId").is_none()
        {
            return json_resp(
                409,
                &json!({
                    "code": "container_descendant_rekeys_required",
                    "error": "descendants required",
                    "requiredContainerIds": self.require_carried_ids,
                }),
            );
        }
        self.commit_count += 1;
        let mut gp_ack = if base.contains(ADMIN_GRP) {
            Self::append_committed_policy(&mut self.admins_entries, &body["groupPolicy"])
        } else {
            Self::append_committed_policy(&mut self.members_entries, &body["groupPolicy"])
        };
        if body["groupPolicy"].get("carriedRekeyStageId").is_some() {
            let inline = body["groupPolicy"]["containerMutations"]
                .as_array()
                .map_or(&[][..], Vec::as_slice);
            let acks: Vec<Value> = inline
                .iter()
                .chain(self.staged_mutations.iter())
                .map(|req| {
                    let cid = req["event"]["objectId"].as_str().unwrap();
                    let proj = if self.container["containerId"].as_str() == Some(cid) {
                        &self.container
                    } else {
                        &self.extra_containers[cid]
                    };
                    let prev = &proj["path"].as_array().unwrap().last().unwrap()["state"];
                    let parent_id = prev.get("parentContainerId").and_then(Value::as_str);
                    ack_from_mutation_request(req, Some(prev), None, parent_id, None)
                })
                .collect();
            gp_ack
                .as_object_mut()
                .unwrap()
                .insert("containerMutations".to_owned(), Value::Array(acks));
        }
        let op_ack =
            Self::append_committed_policy(&mut self.org_entries, &body["organizationPolicy"]);
        json_resp(
            200,
            &json!({
                "groupPolicy": gp_ack,
                "organizationPolicy": op_ack,
            }),
        )
    }
}

/// Merges one single-item writer-projection batch response into `target`.
pub(crate) fn merge_projection_batch_item(target: &mut Value, mut one: Value) {
    for key in ["bundles", "policyEvidenceByOrganization"] {
        target[key]
            .as_object_mut()
            .unwrap()
            .append(one[key].as_object_mut().unwrap());
    }
    target["results"]
        .as_array_mut()
        .unwrap()
        .push(one["results"][0].take());
}

impl HttpPort for StatefulPersonalOrgHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let path = request.url.strip_prefix(ORIGIN).unwrap_or(&request.url);
        if path.starts_with("/auth/") {
            self.auth_fetches += 1;
            return self.chain.send(request);
        }
        let (base, query) = path.split_once('?').unwrap_or((path, ""));
        let after_version = query
            .split('&')
            .find_map(|pair| pair.strip_prefix("afterVersion="))
            .and_then(|raw| raw.parse::<u64>().ok())
            .unwrap_or(0);
        if request.method == HttpMethod::Get {
            if base == format!("/principals/organization/{ORG_ID}/policy") {
                return Ok(json_resp(
                    200,
                    &Self::policy_page_after(
                        "organization",
                        ORG_ID,
                        &self.org_entries,
                        after_version,
                    ),
                ));
            }
            if base == format!("/principals/group/{ADMIN_GRP}/policy") {
                return Ok(json_resp(
                    200,
                    &Self::policy_page_after(
                        "group",
                        ADMIN_GRP,
                        &self.admins_entries,
                        after_version,
                    ),
                ));
            }
            if base == format!("/principals/group/{MEMBER_GRP}/policy") {
                return Ok(json_resp(
                    200,
                    &Self::policy_page_after(
                        "group",
                        MEMBER_GRP,
                        &self.members_entries,
                        after_version,
                    ),
                ));
            }
        }
        if base == "/containers/writer-projections/query" {
            if let Some(next_chain) = self.next_chain.take() {
                self.chain = next_chain;
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let ids = body["containerIds"].as_array().unwrap();
            let mut answer = json!({
                "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
                "results": [],
            });
            for id in ids {
                let id_str = id.as_str().unwrap_or_default();
                let one: Value = if !self.container.is_null()
                    && self.container["containerId"] == *id
                {
                    serde_json::from_slice(
                        &encode_container_query_response(&[&self.container]).body,
                    )
                    .unwrap()
                } else if let Some(extra) = self.extra_containers.get(id_str) {
                    serde_json::from_slice(&encode_container_query_response(&[extra]).body).unwrap()
                } else if self.deletion["containerId"] == *id {
                    serde_json::from_slice(&encode_deletions(&[&self.deletion]).body).unwrap()
                } else {
                    let failure = json!({
                        "status": 404, "code": "container_not_found", "error": "deleted",
                    });
                    json!({
                        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
                        "results": [{ "containerId": id, "failure": failure }],
                    })
                };
                merge_projection_batch_item(&mut answer, one);
            }
            return Ok(json_resp(200, &answer));
        }
        if let Some(resp) = self.handle_stage_request(request, base) {
            return Ok(resp);
        }
        if request.method == HttpMethod::Put && base.ends_with("/policy-commit") {
            return Ok(self.handle_policy_commit(request, base));
        }
        Ok(json_resp(
            404,
            &json!({ "error": format!("unmocked {:?} {path}", request.method) }),
        ))
    }
}

/// Alice, whose device `mat` makes containers that she holds a grant to.
pub(crate) fn container_owner(rng: &mut TestRng, mat: &mut DeviceActorMaterial) -> UserActor {
    let mut alice = UserActor::new(rng, ORG_ID, ALICE, &mat.signer_device_id);
    let author = &mut alice.author;
    author.signer_public_key.clone_from(&mat.signing_public_key);
    author.signer_secret_key.clone_from(&mat.signing_secret_key);
    let key = (alice.target.key_fingerprint.clone(), alice.kem_sk.clone());
    let _ = mat.user_keys.insert(key.0, key.1);
    alice
}

/// Enrolls `dev4` onto a clone of `chain` (optionally removing `remove_device_id`)
/// and returns the updated chain, `dev4`'s signing actor, and the new head hash.
pub(crate) fn enroll_dev4(
    chain: &StatefulDeviceChainHttp,
    root: &RootKeyMaterial,
    rng: &mut TestRng,
    remove_device_id: Option<&str>,
) -> (StatefulDeviceChainHttp, UserActor, String) {
    let mut later_chain = chain.clone();
    let dir4 = TempTestDir::new("pers-rot-dev4");
    let mut db4 = open_chacha_db(&dir4, "d4.db", 0x44);
    let clock = FixedClock(NOW_MS);
    let mut dev4_client = SyncHttpClient::new(ORIGIN, &mut later_chain, &clock).unwrap();
    dev4_client
        .set_session(SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    let DeviceEnrollmentOutcome::Enrolled { .. } = enroll_user_device(
        &mut db4,
        &mut dev4_client,
        &PureRustBulkCrypto,
        rng,
        &crate::auth::device_enrollment::EnrollUserDeviceInput {
            user_id: ALICE,
            root_keys: root,
            label: Some("dev4"),
            descriptor: None,
            now_iso: NOW_ISO,
        },
    )
    .unwrap() else {
        panic!("expected dev4 enrolled");
    };
    drop(dev4_client);
    let mut dev4_mat = build_user_keys_map(&mut db4);
    let dev4_alice = container_owner(rng, &mut dev4_mat);
    if let Some(id) = remove_device_id {
        let _ = remove_device(&mut db4, &mut later_chain, rng, root, id);
    }
    let head = later_chain.head.as_ref().unwrap()["stateHash"]
        .as_str()
        .unwrap()
        .to_owned();
    (later_chain, dev4_alice, head)
}
