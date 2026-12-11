//! Local organization/policy-journal commands (`measureOrgDeviceDataUsage`,
//! `getPolicyJournalStatus`, `abandonPolicyJournal`,
//! `discardUnreadablePolicyJournal`) and parameter parsers for
//! `remoteOrgWorkflow`.

use serde_json::{Value, json};
use tearleads_engine::admin::org_billing::NativeSubscriptionStore;
use tearleads_engine::admin::org_usage::{
    PendingBlobDeletionsQuery, measure_organization_device_data_usage,
};
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, DeviceSignerScope, JournalReadResult, PrincipalMutationJournalScope,
    UnreadableJournalReason, abandon_journaled_principal_mutation,
    discard_unreadable_journaled_principal_mutation, read_journaled_principal_mutation,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands::{opt_bool, opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote_tape::{opt_u32, req_b64_bytes};

/// Parsed billing action for `remoteOrgWorkflow` (`operation == "billing"`).
#[derive(Debug)]
pub(crate) enum OrgBillingOp {
    GetStatus,
    GetHistory,
    GetManagementUrl,
    CheckNativeEligibility {
        store: NativeSubscriptionStore,
    },
    StartTrial,
    ClaimNativeSubscription {
        store: NativeSubscriptionStore,
    },
    GetStripeOptions,
    CreateStripeCheckout {
        price_id: String,
    },
    CreateStripeCheckoutSession {
        price_id: String,
        return_url: String,
    },
    CancelStripeSubscription,
    ChangeStripePlan {
        price_id: String,
        current_seat_count: u64,
    },
}

/// Parsed tape-driven organization remote workflow specification.
#[derive(Debug)]
pub(crate) enum OrgWorkflowSpec {
    SyncDataUsage {
        organization_id: String,
        requester_user_id: String,
    },
    ListPendingBlobDeletions {
        organization_id: String,
        query: PendingBlobDeletionsQuery,
    },
    Billing {
        organization_id: String,
        action: OrgBillingOp,
    },
    PolicyJournalRecover {
        scope: PrincipalMutationJournalScope,
        signing_public_key: Vec<u8>,
        read_model_cursor: Option<String>,
    },
}

impl OrgWorkflowSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::SyncDataUsage { .. } => "syncDataUsage",
            Self::ListPendingBlobDeletions { .. } => "listPendingBlobDeletions",
            Self::Billing { .. } => "billing",
            Self::PolicyJournalRecover { .. } => "policyJournalRecover",
        }
    }
}

fn parse_native_store(params: &Value) -> Result<NativeSubscriptionStore, (&'static str, String)> {
    match req_str(params, "store")? {
        "app_store" => Ok(NativeSubscriptionStore::AppStore),
        "play_store" => Ok(NativeSubscriptionStore::PlayStore),
        "test_store" => Ok(NativeSubscriptionStore::TestStore),
        other => Err((
            "invalid_params",
            format!("unknown native subscription store '{other}'"),
        )),
    }
}

fn parse_journal_scope(
    params: &Value,
) -> Result<PrincipalMutationJournalScope, (&'static str, String)> {
    let scope = params.get("scope").unwrap_or(params);
    let device_signer = match scope.get("deviceSigner") {
        None | Some(Value::Null) => None,
        Some(obj) => Some(DeviceSignerScope {
            device_id: req_str(obj, "deviceId")?.to_owned(),
            fingerprint: req_str(obj, "fingerprint")?.to_owned(),
        }),
    };
    Ok(PrincipalMutationJournalScope {
        identity_trust_domain: req_str(scope, "identityTrustDomain")?.to_owned(),
        organization_id: req_str(scope, "organizationId")?.to_owned(),
        user_id: req_str(scope, "userId")?.to_owned(),
        signing_fingerprint: req_str(scope, "signingFingerprint")?.to_owned(),
        device_signer,
    })
}

fn parse_authored_mutation(
    value: &Value,
) -> Result<AuthoredPrincipalMutation, (&'static str, String)> {
    let kind = req_str(value, "kind")?;
    let group_id = req_str(value, "groupId")?.to_owned();
    let request = value
        .get("request")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| {
            (
                "invalid_params",
                "'request' must be a JSON object".to_owned(),
            )
        })?;
    match kind {
        "compound" => Ok(AuthoredPrincipalMutation::Compound { group_id, request }),
        "group-create" => Ok(AuthoredPrincipalMutation::GroupCreate { group_id, request }),
        "group-delete" => Ok(AuthoredPrincipalMutation::GroupDelete { group_id, request }),
        other => Err((
            "invalid_params",
            format!("unknown authored principal mutation kind '{other}'"),
        )),
    }
}

/// Parses tape-driven `remoteOrgWorkflow` parameters (operations other than `syncReadModel`).
pub(crate) fn parse_org_workflow_spec(
    operation: &str,
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    match operation {
        "syncDataUsage" => Ok(OrgWorkflowSpec::SyncDataUsage {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            requester_user_id: req_str(params, "requesterUserId")?.to_owned(),
        }),
        "listPendingBlobDeletions" => Ok(OrgWorkflowSpec::ListPendingBlobDeletions {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            query: PendingBlobDeletionsQuery {
                cursor: opt_str(params, "cursor")?.map(str::to_owned),
                limit: opt_u32(params, "limit")?,
            },
        }),
        "billing" => {
            let organization_id = req_str(params, "organizationId")?.to_owned();
            let action = match req_str(params, "action")? {
                "getStatus" => OrgBillingOp::GetStatus,
                "getHistory" => OrgBillingOp::GetHistory,
                "getManagementUrl" => OrgBillingOp::GetManagementUrl,
                "checkNativeEligibility" => OrgBillingOp::CheckNativeEligibility {
                    store: parse_native_store(params)?,
                },
                "startTrial" => OrgBillingOp::StartTrial,
                "claimNativeSubscription" => OrgBillingOp::ClaimNativeSubscription {
                    store: parse_native_store(params)?,
                },
                "getStripeOptions" => OrgBillingOp::GetStripeOptions,
                "createStripeCheckout" => OrgBillingOp::CreateStripeCheckout {
                    price_id: req_str(params, "priceId")?.to_owned(),
                },
                "createStripeCheckoutSession" => OrgBillingOp::CreateStripeCheckoutSession {
                    price_id: req_str(params, "priceId")?.to_owned(),
                    return_url: req_str(params, "returnUrl")?.to_owned(),
                },
                "cancelStripeSubscription" => OrgBillingOp::CancelStripeSubscription,
                "changeStripePlan" => {
                    let price_id = req_str(params, "priceId")?.to_owned();
                    let current_seat_count = params
                        .get("currentSeatCount")
                        .and_then(Value::as_u64)
                        .filter(|&n| n >= 1)
                        .ok_or_else(|| {
                            (
                                "invalid_params",
                                "'currentSeatCount' must be an integer >= 1".to_owned(),
                            )
                        })?;
                    OrgBillingOp::ChangeStripePlan {
                        price_id,
                        current_seat_count,
                    }
                }
                other => {
                    return Err((
                        "invalid_params",
                        format!("unknown org billing action '{other}'"),
                    ));
                }
            };
            Ok(OrgWorkflowSpec::Billing {
                organization_id,
                action,
            })
        }
        "policyJournalRecover" => Ok(OrgWorkflowSpec::PolicyJournalRecover {
            scope: parse_journal_scope(params)?,
            signing_public_key: req_b64_bytes(params, "signingPublicKeyBase64")?,
            read_model_cursor: opt_str(params, "readModelCursor")?.map(str::to_owned),
        }),
        other => Err((
            "invalid_params",
            format!("unknown remoteOrgWorkflow operation '{other}'"),
        )),
    }
}

/// Pure-local command: `measureOrgDeviceDataUsage`.
pub(crate) fn cmd_measure_org_device_data_usage<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let organization_id = req_str(params, "organizationId")?;
    let mut storage = HostStoragePort::new(host);
    let usage = measure_organization_device_data_usage(&mut storage, organization_id)
        .map_err(|e| ("org_error", e.to_string()))?;
    let breakdown: Vec<Value> = usage
        .documents
        .breakdown
        .iter()
        .map(|b| {
            json!({
                "category": b.category.as_str(),
                "byteLength": b.byte_length,
                "documentCount": b.document_count,
            })
        })
        .collect();
    Ok(json!({
        "organizationId": usage.organization_id,
        "documents": {
            "breakdown": breakdown,
            "byteLength": usage.documents.byte_length,
            "documentCount": usage.documents.document_count,
        },
        "blobs": {
            "blobCount": usage.blobs.blob_count,
            "byteLength": usage.blobs.byte_length,
        },
        "totalByteLength": usage.total_byte_length,
    }))
}

/// Pure-local command: `getPolicyJournalStatus`.
pub(crate) fn cmd_get_policy_journal_status<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let scope = parse_journal_scope(params)?;
    let signing_public_key = req_b64_bytes(params, "signingPublicKeyBase64")?;
    let mut storage = HostStoragePort::new(host);
    let res = read_journaled_principal_mutation(&mut storage, &scope, &signing_public_key)
        .map_err(|e| ("policy_journal_error", e.to_string()))?;
    Ok(match res {
        JournalReadResult::Empty => json!({ "status": "empty" }),
        JournalReadResult::Pending(mutation) => json!({
            "status": "pending",
            "mutation": mutation.to_json(),
        }),
        JournalReadResult::Unreadable { record_id, reason } => json!({
            "status": "unreadable",
            "recordId": record_id,
            "reason": match reason {
                UnreadableJournalReason::Authentication => "authentication",
                UnreadableJournalReason::Format => "format",
            },
        }),
    })
}

/// Pure-local command: `abandonPolicyJournal`.
pub(crate) fn cmd_abandon_policy_journal<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let scope = parse_journal_scope(params)?;
    let signing_public_key = req_b64_bytes(params, "signingPublicKeyBase64")?;
    let expected_val = params.get("expectedMutation").ok_or_else(|| {
        (
            "invalid_params",
            "missing 'expectedMutation' object".to_owned(),
        )
    })?;
    let expected = parse_authored_mutation(expected_val)?;
    let ack = opt_bool(params, "acknowledgeUnknownOutcome", false)?;
    let mut storage = HostStoragePort::new(host);
    let abandoned = abandon_journaled_principal_mutation(
        &mut storage,
        &scope,
        &signing_public_key,
        &expected,
        ack,
    )
    .map_err(|e| ("policy_journal_error", e.to_string()))?;
    Ok(json!({ "abandoned": abandoned }))
}

/// Pure-local command: `discardUnreadablePolicyJournal`.
pub(crate) fn cmd_discard_unreadable_policy_journal<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let scope = parse_journal_scope(params)?;
    let signing_public_key = req_b64_bytes(params, "signingPublicKeyBase64")?;
    let expected_record_id = req_str(params, "expectedRecordId")?;
    let ack = opt_bool(params, "acknowledgeUnknownOutcome", false)?;
    let mut storage = HostStoragePort::new(host);
    let discarded = discard_unreadable_journaled_principal_mutation(
        &mut storage,
        &scope,
        &signing_public_key,
        expected_record_id,
        ack,
    )
    .map_err(|e| ("policy_journal_error", e.to_string()))?;
    Ok(json!({ "discarded": discarded }))
}

/// Dirty slice attribution for local policy-journal mutations.
pub(crate) fn dirty_slices_for_policy_journal_command(
    method: &str,
    result: &Value,
) -> Vec<SliceId> {
    let changed = match method {
        "abandonPolicyJournal" => result.get("abandoned").and_then(Value::as_bool),
        "discardUnreadablePolicyJournal" => result.get("discarded").and_then(Value::as_bool),
        _ => None,
    };
    if changed == Some(true) {
        vec![SliceId::OrgManager, SliceId::SystemMonitor]
    } else {
        Vec::new()
    }
}
