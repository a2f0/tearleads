//! Step-tape integration tests exercising `GroupPolicyStageDriver` inside
//! `submit_staged_group_commit` (commit, definite refusal `DELETE`, and
//! `OutcomeUnknown` stage preservation).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpRequest, HttpResponse, SqlQuery, StoragePort,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalSubmitOutcome, PrincipalMutationJournalScope,
};
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, PrincipalHeadRef, PrincipalSigner,
    build_initial_group_policy, build_initial_organization_policy, compute_authored_policy_head,
};
use tearleads_engine::sync::WriterKeyMap;
use tearleads_engine::sync::executor::SignedAccessSideEffects;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SessionContext;
use tearleads_engine::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use super::dummy_head;
use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::org::groups::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::org::groups::commands_remote_org_remat::ContainerRewrite;
use crate::org::groups::commands_remote_org_remat_plan::{
    PlannedGroupBatch, RematBatchState, RematClientPorts, RematMutationInputs,
};
use crate::org::groups::commands_remote_org_remat_staged::submit_staged_group_commit;
use crate::org::tests_remote_org_mutations::gen_keys;
use crate::remote::remote_tape::{RecordedHttpStep, http_request_digest, is_mutating_http_request};
use crate::sync::commands_sync_creds::SyncAuthorInputCore;
use crate::sync::sync_effects::StepHttpPort;
use crate::test_host::NativeCallbackHost;

#[derive(Clone, Copy)]
enum GroupDriverCase {
    Commit,
    Refuse409,
    Unknown500,
    Chunk500,
}

fn json_http_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

const STAGE_ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const STAGE_GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const STAGE_MEMBER_GROUP_ID: &str = "44444444-4444-4444-8444-444444444444";
pub(super) const STAGE_USER_ID: &str = "33333333-3333-4333-8333-333333333333";

fn answer_group_stage_req(req: &HttpRequest, case: GroupDriverCase) -> HttpResponse {
    let body: Value = if req.body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&req.body).unwrap()
    };
    if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
        assert_eq!(body["targetKind"], "principal_policy");
        assert_eq!(body["targetPrincipalId"], STAGE_GROUP_ID);
        return json_http_resp(
            201,
            &json!({
                "stageId": "stage-grp-1",
                "expectedContainerIds": ["ctr-carried"],
                "stagedContainerIds": [],
                "missingContainerIds": ["ctr-carried"],
                "staleContainerIds": [],
                "expiresAt": "2026-12-28T20:15:00.000Z"
            }),
        );
    }
    if req.method == HttpMethod::Put && req.url.ends_with("/stage-grp-1/chunks") {
        if matches!(case, GroupDriverCase::Chunk500) {
            return json_http_resp(500, &json!({ "error": "chunk failed" }));
        }
        return json_http_resp(
            200,
            &json!({
                "stageId": "stage-grp-1",
                "expectedContainerIds": ["ctr-carried"],
                "stagedContainerIds": ["ctr-carried"],
                "missingContainerIds": [],
                "staleContainerIds": [],
                "expiresAt": "2026-12-28T20:15:00.000Z"
            }),
        );
    }
    if req.method == HttpMethod::Delete && req.url.ends_with("/stage-grp-1") {
        return json_http_resp(204, &Value::Null);
    }
    assert!(req.url.ends_with(&format!(
        "/organizations/{STAGE_ORG_ID}/groups/{STAGE_GROUP_ID}/policy-commit"
    )));
    assert_eq!(body["groupPolicy"]["carriedRekeyStageId"], "stage-grp-1");
    assert_eq!(
        body["groupPolicy"]["containerMutations"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    match case {
        GroupDriverCase::Commit => {
            let grp_head = compute_authored_policy_head(&body["groupPolicy"]).unwrap();
            let org_head = compute_authored_policy_head(&body["organizationPolicy"]).unwrap();
            let to_receipt = |h: &PrincipalHeadRef| {
                json!({
                    "createdAt": "2026-12-28T20:00:00.000Z",
                    "head": {
                        "principalType": h.principal_type,
                        "principalId": h.principal_id,
                        "version": h.version,
                        "keyEpoch": h.key_epoch,
                        "stateHash": h.state_hash,
                        "keyFingerprint": h.key_fingerprint
                    },
                    "containerMutations": []
                })
            };
            json_http_resp(
                200,
                &json!({
                    "groupPolicy": to_receipt(&grp_head),
                    "organizationPolicy": to_receipt(&org_head)
                }),
            )
        }
        GroupDriverCase::Refuse409 => json_http_resp(
            409,
            &json!({ "code": "principal_policy_conflict", "error": "conflict" }),
        ),
        GroupDriverCase::Unknown500 | GroupDriverCase::Chunk500 => {
            json_http_resp(500, &json!({ "error": "server error" }))
        }
    }
}

fn make_group_driver_spec(
    host: &NativeCallbackHost,
) -> (ContainerMutationAuthor, GroupCommitSpec, Value) {
    let alice = gen_keys(0xA1);
    let root_fp = hex_lower(&sha256_bytes(&alice.verify_key));
    let mut rng = HostRng::new(host);
    {
        let mut storage = HostStoragePort::new(host);
        tearleads_client::schema::ensure_full_database_schema(&mut storage, 1_765_000_000_000)
            .unwrap();
    }
    alice.verify_as(host, STAGE_USER_ID);
    let mut storage = HostStoragePort::new(host);
    let signer = PrincipalSigner {
        user_id: STAGE_USER_ID,
        device_id: "root",
        signing_public_key: &alice.verify_key,
        signing_secret_key: &alice.sign_key,
        checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
    };
    let (proj_entry, member_target) = alice.group_member(STAGE_USER_ID, "admin");
    let make_grp = |rng: &mut HostRng<'_, NativeCallbackHost>, gid: &str| {
        build_initial_group_policy(
            rng,
            &signer,
            &InitialGroupPolicyInput {
                group_id: gid,
                payload_ciphertext: "ct-grp",
                initial_projection: std::slice::from_ref(&proj_entry),
                initial_member_targets: std::slice::from_ref(&member_target),
                initial_grants: &[],
                external_authority: None,
                signed_at: "2026-12-28T20:00:00.000Z",
            },
        )
        .unwrap()
    };
    let grp = make_grp(&mut rng, STAGE_GROUP_ID);
    let mem = make_grp(&mut rng, STAGE_MEMBER_GROUP_ID);
    let group_heads = [grp.head.clone(), mem.head];
    let org = build_initial_organization_policy(
        &mut rng,
        &signer,
        &InitialOrgPolicyInput {
            organization_id: STAGE_ORG_ID,
            admin_group_id: STAGE_GROUP_ID,
            member_group_id: STAGE_MEMBER_GROUP_ID,
            group_heads: &group_heads,
            founder_projection: &proj_entry,
            founder_target: &member_target,
            signed_at: "2026-12-28T20:00:00.000Z",
        },
    )
    .unwrap();
    let author = ContainerMutationAuthor {
        organization_id: STAGE_ORG_ID.to_owned(),
        signer_user_id: STAGE_USER_ID.to_owned(),
        signer_device_id: "root".to_owned(),
        signer_public_key: alice.verify_key,
        signer_secret_key: alice.sign_key.into(),
    };
    let spec = GroupCommitSpec {
        scope: PrincipalMutationJournalScope {
            identity_trust_domain: "https://api.test".to_owned(),
            organization_id: STAGE_ORG_ID.to_owned(),
            user_id: STAGE_USER_ID.to_owned(),
            signing_fingerprint: root_fp,
            device_signer: None,
        },
        group_id: STAGE_GROUP_ID.to_owned(),
        read_model_cursor: None,
        change: RequestedGroupChange::Edit(GroupCommitChange::Delete),
        chosen_group_name: None,
        author: SyncAuthorInputCore::Explicit(author.clone()),
        caller_keys: CallerUnwrapKeys::default(),
    };
    let compound = json!({
        "groupPolicy": grp.request_json,
        "organizationPolicy": org.request_json
    });
    (author, spec, compound)
}

fn make_group_driver_rewrite() -> ContainerRewrite {
    use tearleads_engine::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation;

    ContainerRewrite {
        state: RematBatchState {
            projections_by_id: std::collections::BTreeMap::new(),
            authored_paths: Vec::new(),
            rotated_container_ids: StringSet::new(),
            temp_keks: StringMap::new(),
        },
        member_heads: Vec::new(),
        group_batch: PlannedGroupBatch {
            mutations: vec![
                PlannedContainerMutation::new(
                    dummy_head("ctr-inline"),
                    json!({ "id": "ctr-inline" }),
                ),
                PlannedContainerMutation::new(
                    dummy_head("ctr-carried"),
                    json!({ "id": "ctr-carried" }),
                ),
            ],
            carried_container_ids: StringSet::from_iter(["ctr-carried".to_owned()]),
        },
        renewed: StringSet::new(),
    }
}

fn exec_sql<S: StoragePort + ?Sized>(storage: &mut S, sql: &str) {
    let _ = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
}

fn run_group_driver_case(
    case: GroupDriverCase,
) -> (
    Result<JournalSubmitOutcome, tearleads_engine::sync::SyncError>,
    Vec<(HttpMethod, String)>,
) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let (author, spec, base_compound) = make_group_driver_spec(&host);
    let (user_targets, group_policies) = (StringMap::new(), StringMap::new());
    let sink = RefCell::new(SignedAccessSideEffects::default());
    let inputs = RematMutationInputs {
        author: &author,
        user_targets: &user_targets,
        user_chain_histories: None,
        caller_keys: &spec.caller_keys,
        group_policies: &group_policies,
        signed_access_sink: &sink,
        now_iso: "2026-12-28T20:00:00.000Z",
    };
    let (mut tape, mut seen) = (Vec::<RecordedHttpStep>::new(), Vec::new());
    let clock = FixedClock(6_000);
    loop {
        let mut storage = HostStoragePort::new(&host);
        exec_sql(&mut storage, "SAVEPOINT staged_group_test");
        let mut rng = HostRng::new(&host);
        let mut http = StepHttpPort::tape(
            tape.iter()
                .map(|s| RecordedHttpStep {
                    request_digest: s.request_digest,
                    mutating: s.mutating,
                    response: s.response.clone(),
                    answered_at_ms: s.answered_at_ms,
                })
                .collect(),
        );
        let mut client = AdminHttpClient::new("https://api.test", &mut http, &clock).unwrap();
        let _ = client.set_session(SessionContext {
            user_id: STAGE_USER_ID.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: 6_000,
            login_ws_ticket: None,
        });
        let (mut held, mut signers, mut warmed) = (
            HeldProjectionCitations::default(),
            WriterKeyMap::default(),
            Vec::new(),
        );
        let mut ports = RematClientPorts {
            storage: &mut storage,
            client: &mut client,
            rng: &mut rng,
            held: &mut held,
            signers: &mut signers,
            warmed_chains: &mut warmed,
        };
        let mut rewrite = make_group_driver_rewrite();
        let mut mutation = AuthoredPrincipalMutation::Compound {
            group_id: STAGE_GROUP_ID.to_owned(),
            request: base_compound.clone(),
        };
        let outcome =
            submit_staged_group_commit(&mut ports, &inputs, &mut rewrite, &spec, &mut mutation);
        let yielded = matches!(
            &outcome,
            Ok(JournalSubmitOutcome::OutcomeUnknown { error }) if error.is_step_http_yield()
        ) || matches!(&outcome, Err(err) if err.is_step_http_yield());
        if yielded {
            exec_sql(&mut storage, "ROLLBACK TO SAVEPOINT staged_group_test");
            exec_sql(&mut storage, "RELEASE SAVEPOINT staged_group_test");
            let req = http.take_captured().expect("yield must capture request");
            seen.push((req.method, req.url.clone()));
            let resp = answer_group_stage_req(&req, case);
            tape.push(RecordedHttpStep {
                request_digest: http_request_digest(&req),
                mutating: is_mutating_http_request(&req),
                response: Ok(resp),
                answered_at_ms: 6_000,
            });
            continue;
        }
        exec_sql(&mut storage, "RELEASE SAVEPOINT staged_group_test");
        return (outcome, seen);
    }
}

#[test]
fn group_policy_stage_driver_commits_abandons_on_refusal_and_preserves_on_outcome_unknown() {
    let (ok, seen) = run_group_driver_case(GroupDriverCase::Commit);
    assert!(matches!(
        ok.unwrap(),
        JournalSubmitOutcome::Committed { .. }
    ));
    assert!(!seen.iter().any(|(m, _)| *m == HttpMethod::Delete));

    let (refused, seen) = run_group_driver_case(GroupDriverCase::Refuse409);
    assert!(matches!(
        refused.unwrap(),
        JournalSubmitOutcome::InitialRefusal { .. }
    ));
    assert_eq!(
        seen.iter()
            .filter(|(m, _)| *m == HttpMethod::Delete)
            .count(),
        1
    );

    let (unknown, seen) = run_group_driver_case(GroupDriverCase::Unknown500);
    assert!(matches!(
        unknown.unwrap(),
        JournalSubmitOutcome::OutcomeUnknown { .. }
    ));
    assert_eq!(
        seen.iter()
            .filter(|(m, _)| *m == HttpMethod::Delete)
            .count(),
        0,
        "OutcomeUnknown must leave stage alive for journal replay"
    );

    let (chunk_err, seen) = run_group_driver_case(GroupDriverCase::Chunk500);
    assert!(chunk_err.is_err());
    assert_eq!(
        seen.iter()
            .filter(|(m, _)| *m == HttpMethod::Delete)
            .count(),
        1,
        "chunk 500 must still abandon stage-grp-1"
    );
}

#[path = "tests_remote_org_staged_resign.rs"]
pub(super) mod resign_tests;
