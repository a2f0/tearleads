//! Every remote operation against a busy engine: the policy each one declares,
//! and what that policy promises while background sync holds its slot.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;
#[cfg(feature = "billing")]
use tearleads_engine::admin::org_billing::NativeSubscriptionStore;
use tearleads_engine::admin::pending_blobs::PendingBlobDeletionsQuery;
use tearleads_engine::admin::policy_mutations::{
    MemberEncryptionTarget, wrap_principal_secret_for_members,
};
use tearleads_engine::admin::root::{
    RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunsQuery, RootOrganizationsQuery,
    RootPendingBlobDeletionsQuery,
};
use tearleads_engine::sync::mutations::CallerUnwrapKeys;

use crate::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::commands_remote_org::OrgWorkflowSpec;
use crate::commands_remote_org_admission::VerifyRosterRecipientSpec;
#[cfg(feature = "billing")]
use crate::commands_remote_org_billing::{
    OrgBillingOp, OrgBillingSpec, RootBillingAdminOp, RootBillingAdminSpec,
};
use crate::commands_remote_root::{RootAdminOp, RootAdminSpec};
use crate::host_bridge::HostRng;
use crate::remote_operations::{
    AuthOperation, ContainerOperation, DeletePurgeOperation, OrgOperation, RootOperation,
    SyncReadOperation,
};
#[cfg(feature = "billing")]
use crate::remote_operations::{BillingOperation, RootBillingOperation};
use crate::remote_tape::{RemoteTapeSpec, RemoteWorkflowStart};
use crate::tests_http_slot_races::{identity_answer, import_user};
use crate::tests_http_slots::{Sync, sends_http};
use crate::tests_live_sync::setup_authed_engine;
use crate::tests_remote_auth_ops::{call_raw, first_http};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, enroll_root,
};

const NOW_ISO: &str = "2026-06-01T00:00:00.000Z";
const CLAIM_TOKEN: &str = "claim-operations-0123456789";

type PolicyTable = BTreeMap<&'static str, BTreeMap<&'static str, WorkflowExecutionPolicy>>;

macro_rules! policies {
    ($table:ident, $($operation:ident),+) => {
        $($table.insert(
            $operation::KIND,
            $operation::ALL.iter().map(|op| (op.wire_name(), op.policy())).collect(),
        );)+
    };
}

fn policy_table() -> PolicyTable {
    let mut table = PolicyTable::new();
    policies!(
        table,
        AuthOperation,
        OrgOperation,
        ContainerOperation,
        SyncReadOperation,
        DeletePurgeOperation,
        RootOperation
    );
    #[cfg(feature = "billing")]
    policies!(table, BillingOperation, RootBillingOperation);
    table
}

/// `workflow-policies.json` shares the table with other languages. Rewrite it with
/// `UPDATE_WORKFLOW_POLICIES=1 cargo test -p tearleads-engine-wasm policy_file`.
#[cfg(feature = "billing")]
#[test]
fn the_policy_file_matches_the_operation_table() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("workflow-policies.json");
    let rows: BTreeMap<_, BTreeMap<_, _>> = policy_table()
        .into_iter()
        .map(|(kind, operations)| {
            let names = operations
                .into_iter()
                .map(|(operation, policy)| (operation, policy.wire_name()))
                .collect();
            (kind, names)
        })
        .collect();
    let expected = serde_json::to_string_pretty(&rows).unwrap() + "\n";
    if std::env::var_os("UPDATE_WORKFLOW_POLICIES").is_some() {
        std::fs::write(&path, &expected).unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(&path).unwrap_or_default(),
        expected,
        "run UPDATE_WORKFLOW_POLICIES=1 cargo test -p tearleads-engine-wasm policy_file"
    );
}

fn auth(spec: AuthWorkflowSpec) -> RemoteTapeSpec {
    RemoteTapeSpec::AuthWorkflow(Box::new(spec))
}

fn org(spec: OrgWorkflowSpec) -> RemoteTapeSpec {
    RemoteTapeSpec::OrgWorkflow(Box::new(spec))
}

fn root(is_root: bool, op: RootAdminOp) -> RemoteTapeSpec {
    RemoteTapeSpec::RootAdmin(Box::new(RootAdminSpec { is_root, op }))
}

fn root_reads() -> Vec<RootAdminOp> {
    let id = || "11111111-1111-4111-8111-111111111111".to_owned();
    vec![
        RootAdminOp::ListIdentities(RootIdentitiesQuery::default()),
        RootAdminOp::GetIdentity { user_id: id() },
        RootAdminOp::ListIdentityOrganizations { user_id: id() },
        RootAdminOp::ListOrganizations(RootOrganizationsQuery::default()),
        RootAdminOp::GetOrganization {
            organization_id: id(),
        },
        RootAdminOp::ListOrganizationIdentities {
            organization_id: id(),
            cursor: None,
            limit: None,
        },
        RootAdminOp::GetOrganizationDataUsage {
            organization_id: id(),
        },
        RootAdminOp::ListDataUsageReport(RootOrganizationsQuery::default()),
        RootAdminOp::ListPendingBlobDeletions(RootPendingBlobDeletionsQuery::default()),
        RootAdminOp::GetOpsHealthReport,
        RootAdminOp::ListJobs,
        RootAdminOp::ListJobRuns {
            job_id: "job-1".to_owned(),
            query: RootJobRunsQuery::default(),
        },
        RootAdminOp::GetJobRun {
            job_id: "job-1".to_owned(),
            run_id: id(),
        },
        RootAdminOp::ListAuditEvents(RootAuditEventsQuery::default()),
    ]
}

/// Every concurrent workflow that the generic runner drives, apart from pairing
/// steps that need a pairing to exist.
fn concurrent_reads() -> Vec<RemoteTapeSpec> {
    let org_id = || "11111111-1111-4111-8111-111111111111".to_owned();
    let mut specs = vec![
        auth(AuthWorkflowSpec::StartDevicePairing { descriptor: None }),
        auth(AuthWorkflowSpec::ListSessions),
        auth(AuthWorkflowSpec::TwoFactorStatus),
        org(OrgWorkflowSpec::SyncDataUsage {
            organization_id: org_id(),
            requester_user_id: "u-1".to_owned(),
        }),
        org(OrgWorkflowSpec::ListPendingBlobDeletions {
            organization_id: org_id(),
            query: PendingBlobDeletionsQuery::default(),
        }),
        org(OrgWorkflowSpec::ListUserOrganizations),
        org(OrgWorkflowSpec::VerifyRosterRecipient(Box::new(
            VerifyRosterRecipientSpec {
                organization_id: org_id(),
                user_id: "u-2".to_owned(),
                members_group_id: None,
                members_state_hash: None,
                signers: Vec::new(),
            },
        ))),
    ];
    specs.extend(root_reads().into_iter().map(|op| root(true, op)));
    #[cfg(feature = "billing")]
    {
        let billing = |action| {
            RemoteTapeSpec::BillingWorkflow(Box::new(OrgBillingSpec {
                organization_id: org_id(),
                action,
            }))
        };
        let root_billing = |op| {
            RemoteTapeSpec::RootBillingAdmin(Box::new(RootBillingAdminSpec { is_root: true, op }))
        };
        specs.extend([
            billing(OrgBillingOp::GetStatus),
            billing(OrgBillingOp::GetHistory),
            billing(OrgBillingOp::GetManagementUrl),
            billing(OrgBillingOp::CheckNativeEligibility {
                store: NativeSubscriptionStore::AppStore,
            }),
            billing(OrgBillingOp::GetStripeOptions),
            root_billing(RootBillingAdminOp::ListOrganizationRevenuecatEvents {
                organization_id: org_id(),
                cursor: None,
                limit: None,
            }),
            root_billing(RootBillingAdminOp::ListRevenuecatEventsReport {
                cursor: None,
                limit: None,
                disposition: None,
            }),
        ]);
    }
    specs
}

const fn table_row(spec: &RemoteTapeSpec) -> (&'static str, &'static str) {
    match spec {
        RemoteTapeSpec::AuthWorkflow(s) => (AuthOperation::KIND, s.operation().wire_name()),
        RemoteTapeSpec::OrgWorkflow(s) => (OrgOperation::KIND, s.operation().wire_name()),
        RemoteTapeSpec::ContainerMutation(s) => {
            (ContainerOperation::KIND, s.operation().wire_name())
        }
        RemoteTapeSpec::ContainerDeletePurge(s) => {
            (DeletePurgeOperation::KIND, s.operation().wire_name())
        }
        RemoteTapeSpec::RootAdmin(s) => (RootOperation::KIND, s.operation().wire_name()),
        #[cfg(feature = "billing")]
        RemoteTapeSpec::BillingWorkflow(s) => {
            (BillingOperation::KIND, s.action.operation().wire_name())
        }
        #[cfg(feature = "billing")]
        RemoteTapeSpec::RootBillingAdmin(s) => {
            (RootBillingOperation::KIND, s.operation().wire_name())
        }
    }
}

/// Concurrent operations that have a step machine or their own command, and
/// pairing steps, which the tests below and in the sibling modules run.
const COVERED_ELSEWHERE: [(&str, &str); 13] = [
    ("remoteAuthWorkflow", "pollDevicePairingStatus"),
    ("remoteAuthWorkflow", "cancelDevicePairing"),
    ("remoteAuthWorkflow", "inspectDevicePairing"),
    ("remoteAuthWorkflow", "deviceStateRead"),
    ("remoteAuthWorkflow", "listDevices"),
    ("remoteOrgWorkflow", "syncReadModel"),
    ("remoteOrgWorkflow", "loadPolicyHistory"),
    ("remoteOrgWorkflow", "importVerifiedUser"),
    ("remoteContainerMutation", "verifyDocumentHistory"),
    ("sync", "syncQueryContainerProjections"),
    ("sync", "syncPullDocumentPage"),
    ("sync", "syncFetchPurgeProof"),
    ("sync", "syncListDocumentAttachments"),
];

#[test]
fn the_matrix_covers_every_concurrent_operation() {
    let declared: BTreeSet<_> = policy_table()
        .into_iter()
        .flat_map(|(kind, operations)| operations.into_iter().map(move |row| (kind, row)))
        .filter(|(_, (_, policy))| {
            matches!(policy, WorkflowExecutionPolicy::ForegroundConcurrent { .. })
        })
        .map(|(kind, (operation, _))| (kind, operation))
        .collect();
    let covered: BTreeSet<_> = concurrent_reads()
        .iter()
        .map(table_row)
        .chain(COVERED_ELSEWHERE)
        .collect();
    assert_eq!(declared, covered);
}

/// Starts `spec` and returns what the caller sees.
fn start(sync: &mut Sync, spec: RemoteTapeSpec) -> Result<Value, (&'static str, String)> {
    let runtime = sync.state.sync.as_mut().unwrap();
    let (effects, result) = runtime.start_remote_workflow(
        &sync.host,
        RemoteWorkflowStart {
            spec,
            now_ms: 1_775_044_800_000,
            now_iso: NOW_ISO.to_owned(),
            claim_token_digest: None,
        },
    )?;
    Ok(runtime.status_json_with_workflow(&effects, result.as_ref()))
}

#[test]
fn every_concurrent_read_runs_beside_background_sync() {
    for spec in concurrent_reads() {
        let name = table_row(&spec);
        let (mut sync, background) = Sync::with_background_request();
        let started = start(&mut sync, spec).unwrap_or_else(|err| panic!("{name:?}: {err:?}"));
        let request = first_http(&started).0;
        assert_eq!(
            started["activeHttpRequestIds"],
            json!([background, request]),
            "{name:?}"
        );
        // It ends with its own answer while the background request is still out.
        let ended = sync.deliver(request, 500, &json!({ "error": "no" }));
        assert_eq!(
            ended["lastWorkflowResult"]["requestId"],
            json!(request),
            "{name:?}: {ended}"
        );
        assert_eq!(ended["activeHttpRequestIds"], json!([background]));
    }
}

/// Fills the read pool beside the background request already in flight.
fn fill_every_slot(sync: &mut Sync) {
    for index in 0..4 {
        sync.start_read(&format!("ctr-{index}"));
    }
}

#[test]
fn local_workflows_never_wait() {
    let local = || {
        [
            auth(AuthWorkflowSpec::ExportPairingSession {
                pairing_id: "missing".to_owned(),
            }),
            org(OrgWorkflowSpec::RewrapPrincipalMemberEnvelopes {
                current_member_envelopes: Vec::new(),
                expected_encapsulation_public_key: String::new(),
                targets: Vec::new(),
                caller_keys: CallerUnwrapKeys::default(),
            }),
            // Anyone but the root identity is refused here, even for a change.
            root(
                false,
                RootAdminOp::SuspendIdentity {
                    user_id: "u-2".to_owned(),
                },
            ),
        ]
    };
    let (mut sync, _) = Sync::with_background_request();
    let (answer, _) = identity_answer("u-bob", 0x31);
    let pin = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
    sync.deliver(pin, 200, &answer);
    fill_every_slot(&mut sync);
    let expired = json!({ "error": "Session expired", "code": "session_refresh_required" });
    for renewing in [false, true] {
        if renewing {
            let read =
                sync.call("syncStatus", &json!({}))["activeForegroundWorkflowIds"][0].clone();
            let refused = sync.deliver(read.as_u64().unwrap(), 401, &expired);
            assert_eq!(refused["sessionStanding"], "renewing");
        }
        for spec in local() {
            let name = table_row(&spec);
            assert_eq!(spec.execution_policy(), WorkflowExecutionPolicy::LocalOnly);
            let ended = start(&mut sync, spec).unwrap_or_else(|err| panic!("{name:?}: {err:?}"));
            assert_eq!(ended["effects"], json!([]), "{name:?}");
            assert!(!ended["lastWorkflowResult"].is_null(), "{name:?}");
        }
        // Neither does a read that finds its verified answer on this device.
        let cached = sync.call("remoteOrgWorkflow", &import_user("u-bob"));
        assert!(!sends_http(&cached), "{cached}");
        assert_eq!(cached["lastWorkflowResult"]["ok"], true, "{cached}");
    }
}

#[test]
fn envelopes_are_rewrapped_with_the_installed_keys() {
    let (host, state, actor) = setup_authed_engine(true);
    let (group_public, group_secret) = ml_kem1024_keygen(&[0x51; 64]).unwrap();
    let target = MemberEncryptionTarget {
        user_id: actor.target.user_id.clone(),
        user_device_state_hash: actor.target.user_device_state_hash.clone(),
        user_key_epoch: 1,
        public_key: actor.target.public_key.clone(),
    };
    let envelopes = wrap_principal_secret_for_members(
        &mut HostRng::new(&host),
        &group_secret,
        std::slice::from_ref(&target),
    )
    .unwrap();
    let mut sync = Sync { host, state };
    let rewrapped = start(
        &mut sync,
        org(OrgWorkflowSpec::RewrapPrincipalMemberEnvelopes {
            current_member_envelopes: envelopes,
            expected_encapsulation_public_key: encode_canonical_base64(&group_public),
            targets: vec![target],
            caller_keys: CallerUnwrapKeys::default(),
        }),
    )
    .unwrap();
    let data = &rewrapped["lastWorkflowResult"]["data"];
    assert_eq!(data["unwrapped"], true, "{rewrapped}");
    assert_eq!(data["envelopes"].as_array().unwrap().len(), 1);
}

#[test]
fn a_signed_in_device_can_pair_another_while_it_syncs() {
    let (mut sync, background) = Sync::with_background_request();
    let started = sync.call(
        "remoteAuthWorkflow",
        &json!({ "operation": "startDevicePairing", "claimToken": CLAIM_TOKEN }),
    );
    let (request, method, url, _) = first_http(&started);
    assert_eq!(method, "POST");
    assert!(url.ends_with("/auth/device-pairing"), "{url}");
    let pairing_id = "a".repeat(32);
    let paired = sync.deliver(
        request,
        201,
        &json!({
            "pairingId": pairing_id,
            "statusToken": "b".repeat(64),
            "expiresAt": "2026-06-01T00:10:00.000Z",
        }),
    );
    let result = &paired["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{paired}");
    assert_eq!(result["sensitiveResultAvailable"], true);

    // Polling and cancelling find the pairing, still beside the same request.
    for operation in ["pollDevicePairingStatus", "cancelDevicePairing"] {
        let asked = sync.call(
            "remoteAuthWorkflow",
            &json!({ "operation": operation, "pairingId": pairing_id }),
        );
        let request = first_http(&asked).0;
        let answered = sync.deliver(
            request,
            200,
            &json!({
                "pairingId": pairing_id,
                "status": "pending",
                "cancelled": true,
                "expiresAt": "2026-06-01T00:20:00.000Z",
            }),
        );
        assert_eq!(answered["lastWorkflowResult"]["ok"], true, "{answered}");
        assert_eq!(answered["activeHttpRequestIds"], json!([background]));
    }
    let gone = call_raw(
        &sync.host,
        &mut sync.state,
        "remoteAuthWorkflow",
        &json!({ "operation": "pollDevicePairingStatus", "pairingId": pairing_id }),
    );
    assert_eq!(gone["result"]["lastWorkflowResult"]["ok"], false, "{gone}");
}

#[test]
fn overlapping_pairing_workflows_keep_each_others_pairings() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, state) = enroll_root(&mut server, &keys);
    let mut sync = Sync { host, state };
    let start_pairing = json!({ "operation": "startDevicePairing", "claimToken": CLAIM_TOKEN });

    // Another device's token, which this device inspects while it starts its own.
    let (mut other, _) = Sync::with_background_request();
    let begun = other.call("remoteAuthWorkflow", &start_pairing);
    let request = first_http(&begun).0;
    let Sync { host, state } = &mut other;
    let begun = answer_request(host, state, &mut server, &begun, request);
    let workflow_id = begun["lastWorkflowResult"]["requestId"].clone();
    let claimed = other.call(
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": workflow_id, "claimToken": CLAIM_TOKEN }),
    );
    let inspecting = sync.call(
        "remoteAuthWorkflow",
        &json!({
            "operation": "inspectDevicePairing",
            "pairingToken": claimed["data"]["pairingToken"],
        }),
    );
    let starting = sync.call("remoteAuthWorkflow", &start_pairing);
    let (inspect, start) = (first_http(&inspecting).0, first_http(&starting).0);

    let Sync { host, state } = &mut sync;
    let inspected = answer_request(host, state, &mut server, &inspecting, inspect);
    assert_eq!(inspected["lastWorkflowResult"]["ok"], true, "{inspected}");
    let started = answer_request(host, state, &mut server, &starting, start);
    assert_eq!(started["lastWorkflowResult"]["ok"], true, "{started}");
    let runtime = sync.state.sync.as_ref().unwrap();
    assert_eq!(runtime.inspected_pairings.len(), 1);
    assert_eq!(runtime.initiator_pairings.len(), 1);
}
