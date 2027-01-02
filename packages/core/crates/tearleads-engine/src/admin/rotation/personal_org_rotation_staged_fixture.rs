//! A rotation of the Admins group of a personal organization whose folders do not fit one
//! request, and a server that keeps the rest of them in a stage.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_core::canonical::StringMap;

use super::super::super::personal_org_rotation::{
    PersonalOrgRotationActor, PersonalOrgRotationEffects,
};
use super::super::super::personal_org_rotation_acks::{
    SignedPolicyRequest, VerifiedRotationProjection,
};
use super::super::super::personal_org_rotation_remat::RekeyPlanState;
use super::super::super::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, MemberEncryptionTarget,
    PrincipalProjectionEntry, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, compute_authored_policy_head,
};
use super::super::{CarriedRekeySubmitInput, submit_with_carried_rekeys};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::ids::{OrganizationId, PrincipalId};
use crate::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation;
use crate::sync::mutations::{ContainerMutationContext, ContainerMutationPlanHead, SyncLanePorts};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, make_ctx, make_stage_status_json, opened_stage_json,
    request_json, signer_keys_for, uploaded_ids,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(super) const TEST_ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const TEST_GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const TEST_MEMBER_GROUP_ID: &str = "44444444-4444-4444-8444-444444444444";
pub(super) const TEST_USER_ID: &str = "33333333-3333-4333-8333-333333333333";
pub(super) const STAGE_ID: &str = "stage-pers-1";
const SIGNED_AT: &str = "2026-12-28T20:00:00.000Z";

/// Plans a new key for the last folder of `path`, which goes from the root to it. Nobody
/// reads what is signed in the plan.
pub(super) fn plan_folder(state: &mut RekeyPlanState, path: &[&str]) {
    let folder = (*path.last().unwrap()).to_owned();
    let head = ContainerMutationPlanHead {
        container_id: folder.clone(),
        organization_id: TEST_ORG_ID.to_owned(),
        parent_id: None,
        metadata_document_id: format!("meta-{folder}"),
        system_slot: None,
        epoch: 2,
        event_hash: "a".repeat(64),
        manifest_hash: "b".repeat(64),
        body: json!({}),
        event: json!({}),
        manifest: json!({}),
        state: json!({}),
        key_epoch: None,
        keyring: None,
        previous_keyring: None,
        wraps: Vec::new(),
        effective_access_level: "write".to_owned(),
    };
    let request = json!({ "id": folder });
    state
        .mutations
        .push(PlannedContainerMutation::new(head, request));
    let path: Vec<Value> = path
        .iter()
        .map(|id| json!({ "state": { "containerId": id } }))
        .collect();
    let path = VerifiedRotationProjection::from_test_value(json!({ "path": path }));
    state.authored_paths.push(path);
}

/// [`plan_folder`] for a folder below `root`, which the stage carries.
pub(super) fn carry_folder(state: &mut RekeyPlanState, root: &str, folder: String) {
    plan_folder(state, &[root, &folder]);
    let _ = state.carried_container_ids.insert(folder);
}

/// What the rotation asks the server.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Asked {
    Open,
    Upload,
    Abandon,
    Folders,
    Commit,
}

impl Asked {
    fn of(request: &HttpRequest) -> Self {
        let is = |method: HttpMethod, route: &str| {
            request.method == method && request.url.ends_with(route)
        };
        let stages = "/containers/carried-rekey-stages";
        let commit = format!("/organizations/{TEST_ORG_ID}/groups/{TEST_GROUP_ID}/policy-commit");
        if is(HttpMethod::Post, stages) {
            Self::Open
        } else if is(HttpMethod::Put, &format!("{stages}/{STAGE_ID}/chunks")) {
            Self::Upload
        } else if is(HttpMethod::Delete, &format!("{stages}/{STAGE_ID}")) {
            Self::Abandon
        } else if request
            .url
            .ends_with("/containers/writer-projections/query")
        {
            Self::Folders
        } else {
            assert!(request.url.ends_with(&commit), "{}", request.url);
            Self::Commit
        }
    }
}

/// What the server was asked for so far.
#[derive(Default)]
pub(super) struct StageTrace {
    /// The folders of each upload.
    pub(super) uploads: Vec<Vec<String>>,
    pub(super) abandoned: usize,
    /// The group policy of each commit.
    pub(super) commits: Vec<Value>,
}

/// The answer of a server that does as it is asked.
fn accepted(asked: Asked, body: &Value) -> HttpResponse {
    match asked {
        Asked::Open => {
            assert_eq!(body["targetKind"], "principal_policy");
            assert_eq!(body["targetPrincipalId"], TEST_GROUP_ID);
            json_resp(201, &opened_stage_json(STAGE_ID, body))
        }
        Asked::Upload => json_resp(
            200,
            &make_stage_status_json::<&str>(STAGE_ID, &[], &[], &[]),
        ),
        Asked::Abandon => json_resp(204, &Value::Null),
        Asked::Folders => panic!("no folder is asked for"),
        Asked::Commit => {
            let receipt = |policy: &str| {
                let head = compute_authored_policy_head(&body[policy]).unwrap();
                json!({ "createdAt": SIGNED_AT, "head": head.to_json(), "containerMutations": [] })
            };
            let receipts = json!({
                "groupPolicy": receipt("groupPolicy"),
                "organizationPolicy": receipt("organizationPolicy"),
            });
            json_resp(200, &receipts)
        }
    }
}

/// The signed first policies of the Admins group and of the organization.
fn build_personal_policies(rng: &mut SplitMixRng, alice: &UserActor) -> (Value, Value) {
    let signer = PrincipalSigner {
        user_id: TEST_USER_ID,
        device_id: "root",
        signing_public_key: &alice.author.signer_public_key,
        signing_secret_key: &alice.author.signer_secret_key,
        checkpoints: RecipientCheckpoints::none(),
    };
    let founder_projection = PrincipalProjectionEntry {
        user_id: TEST_USER_ID.to_owned(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: alice.target.key_fingerprint.clone(),
    };
    let founder_target = MemberEncryptionTarget {
        user_id: TEST_USER_ID.to_owned(),
        user_key_epoch: u64::from(alice.target.user_key_epoch),
        user_device_state_hash: alice.target.user_device_state_hash.clone(),
        public_key: alice.target.public_key.clone(),
    };
    let [group, members] = [TEST_GROUP_ID, TEST_MEMBER_GROUP_ID].map(|group_id| {
        let input = InitialGroupPolicyInput {
            group_id,
            payload_ciphertext: "ct-grp",
            initial_projection: std::slice::from_ref(&founder_projection),
            initial_member_targets: std::slice::from_ref(&founder_target),
            initial_grants: &[],
            external_authority: None,
            signed_at: SIGNED_AT,
        };
        build_initial_group_policy(rng, &signer, &input).unwrap()
    });
    let organization = InitialOrgPolicyInput {
        organization_id: TEST_ORG_ID,
        admin_group_id: TEST_GROUP_ID,
        member_group_id: TEST_MEMBER_GROUP_ID,
        group_heads: &[group.head.clone(), members.head],
        founder_projection: &founder_projection,
        founder_target: &founder_target,
        signed_at: SIGNED_AT,
    };
    let organization = build_initial_organization_policy(rng, &signer, &organization).unwrap();
    (group.request_json, organization.request_json)
}

/// Alice, for a test that plans the new keys of her folders.
pub(super) struct Planning<'a> {
    pub(super) actor_rng: &'a mut TestRng,
    pub(super) rng: &'a mut SplitMixRng,
    pub(super) alice: &'a UserActor,
    pub(super) ctx: &'a ContainerMutationContext<'a>,
}

/// How a rotation ended.
pub(super) struct Submitted {
    pub(super) result: Result<(), SyncError>,
    pub(super) plan_state: RekeyPlanState,
    pub(super) effects: PersonalOrgRotationEffects,
    pub(super) trace: StageTrace,
}

/// Rotates the Admins group with the new folder keys that `plan` returns. `plan` also
/// returns what the server does other than it is asked: it gets what was asked and, with
/// this request in it, what was asked so far.
pub(super) fn submit_staged<Answer>(
    seed: u8,
    plan: impl FnOnce(Planning<'_>) -> (RekeyPlanState, Answer),
) -> Submitted
where
    Answer: FnMut(Asked, &StageTrace) -> Option<HttpResponse>,
{
    let dir = TempTestDir::new("personal-stage");
    let mut db = open_chacha_db(&dir, "client.db", seed);
    let mut actor_rng = TestRng(seed.wrapping_add(25));
    let mut rng = SplitMixRng(0xCAFE_0000 | u64::from(seed));
    let alice = UserActor::new(&mut actor_rng, TEST_ORG_ID, TEST_USER_ID, "dev-a");
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([(TEST_USER_ID.to_owned(), alice.target.clone())]);
    let group_policies = StringMap::new();
    let signers = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signers,
    );
    let (mut plan_state, mut answer) = plan(Planning {
        actor_rng: &mut actor_rng,
        rng: &mut rng,
        alice: &alice,
        ctx: &ctx,
    });
    let (group_policy, org_policy) = build_personal_policies(&mut rng, &alice);

    let trace = Arc::new(Mutex::new(StageTrace::default()));
    let server_trace = Arc::clone(&trace);
    let mut http = DynamicMockHttp::new(move |request| {
        let (asked, body) = (Asked::of(request), request_json(request));
        let mut trace = server_trace.lock().unwrap();
        match asked {
            Asked::Upload => trace.uploads.push(uploaded_ids(&body)),
            Asked::Abandon => trace.abandoned += 1,
            Asked::Commit => trace.commits.push(body["groupPolicy"].clone()),
            Asked::Open | Asked::Folders => {}
        }
        answer(asked, &trace).unwrap_or_else(|| accepted(asked, &body))
    });
    let clock = FixedClock(5_500);
    let mut client = SyncHttpClient::new("https://api.test", &mut http, &clock).unwrap();
    let _ = client.set_session(crate::test_support::test_session(TEST_USER_ID, clock.0));
    let mut held = HeldProjectionCitations::default();
    let mut ports = SyncLanePorts::new(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let actor = PersonalOrgRotationActor {
        user_id: TEST_USER_ID,
        root_signing_public_key: &alice.author.signer_public_key,
        root_recovery_public_key: &alice.target.public_key,
        signer_device_id: "root",
        device_id: None,
        signer_signing_public_key: &alice.author.signer_public_key,
        signer_signing_secret_key: &alice.author.signer_secret_key,
        user_secret_keys_by_fingerprint: StringMap::new(),
    };
    let input = CarriedRekeySubmitInput {
        actor: &actor,
        organization_id: OrganizationId::new(TEST_ORG_ID),
        group_id: PrincipalId::new(TEST_GROUP_ID),
        group_policy_req: SignedPolicyRequest::from_test_value(group_policy),
        org_policy_req: &SignedPolicyRequest::from_test_value(org_policy),
    };
    let mut effects = PersonalOrgRotationEffects::default();
    let result = submit_with_carried_rekeys(&mut ports, &ctx, input, &mut plan_state, &mut effects);
    let trace = std::mem::take(&mut *trace.lock().unwrap());
    Submitted {
        result: result.map(|_| ()),
        plan_state,
        effects,
        trace,
    }
}
