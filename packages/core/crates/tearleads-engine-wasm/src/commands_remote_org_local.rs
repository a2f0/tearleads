//! Local organization/policy-journal commands (`measureOrgDeviceDataUsage`,
//! `getPolicyJournalStatus`, `abandonPolicyJournal`,
//! `discardUnreadablePolicyJournal`) and parameter parsers for
//! `remoteOrgWorkflow`.

use serde_json::Value;
#[cfg(not(target_arch = "wasm32"))]
use serde_json::json;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
#[cfg(feature = "billing")]
use tearleads_engine::admin::org_billing::NativeSubscriptionStore;
use tearleads_engine::admin::org_usage::PendingBlobDeletionsQuery;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::admin::org_usage::measure_organization_device_data_usage;
#[cfg(not(target_arch = "wasm32"))]
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalReadResult, UnreadableJournalReason,
    abandon_journaled_principal_mutation, discard_unreadable_journaled_principal_mutation,
    read_journaled_principal_mutation,
};
use tearleads_engine::admin::policy_journal::{DeviceSignerScope, PrincipalMutationJournalScope};
use tearleads_engine::admin::policy_mutations::{
    MemberEncryptionTarget, PrincipalHeadRef, PrincipalMemberEnvelope,
};
use tearleads_engine::auth::register::ProvisionedSystemContainerSpec;
use tearleads_engine::sync::mutations::CallerUnwrapKeys;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_viewmodels::slice::SliceId;

#[cfg(not(target_arch = "wasm32"))]
use crate::commands::opt_bool;
use crate::commands::{opt_str, req_str};
use crate::commands_remote_org_admission::{
    FlushPersonalOrgRotationSpec, VerifyRosterRecipientSpec,
};
use crate::commands_remote_org_groups_parse::{
    AddGroupMemberPayload, GroupCreatePayload, JournalSubmissionSpec, RemoveGroupMemberPayload,
};
use crate::commands_remote_org_parse::{
    LeaveOrgPayload, OwnedRetirementPin, parse_extended_org_workflow_spec,
};
use crate::commands_remote_org_remat::GroupCommitRematSpec;
#[cfg(not(target_arch = "wasm32"))]
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote_tape::{opt_u32, req_b64_bytes};

/// Parsed billing action for `remoteOrgWorkflow` (`operation == "billing"`).
#[cfg(feature = "billing")]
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
pub(crate) enum OrgWorkflowSpec {
    SyncDataUsage {
        organization_id: String,
        requester_user_id: String,
    },
    ListPendingBlobDeletions {
        organization_id: String,
        query: PendingBlobDeletionsQuery,
    },
    #[cfg(feature = "billing")]
    Billing {
        organization_id: String,
        action: OrgBillingOp,
    },
    PolicyJournalRecover {
        scope: PrincipalMutationJournalScope,
        signing_public_key: Vec<u8>,
        read_model_cursor: Option<String>,
    },
    CreateOrganization {
        user_id: String,
        organization_id: String,
        root_container_id: String,
        request_body: Value,
        creation_intent: Option<String>,
        replaces_organization_id: Option<String>,
        #[cfg(feature = "billing")]
        native_subscription_restore: bool,
        replacement_signer_public_key: Option<Vec<u8>>,
    },
    ProvisionOrganization {
        user_id: String,
        organization_profile_name: Option<String>,
        roster_profile_nickname: Option<String>,
        system_containers: Vec<ProvisionedSystemContainerSpec>,
        replaces_organization_id: Option<String>,
    },
    FinalizeOrganizationReplacement {
        replaces_organization_id: String,
        user_id: String,
        signer_public_key: Option<Vec<u8>>,
    },
    LeaveOrganization {
        organization_id: String,
        payload: LeaveOrgPayload,
    },
    ListUserOrganizations,
    UpdateOrganizationMembership {
        organization_id: String,
        sync_paused: bool,
    },
    CreateGroup {
        journal: JournalSubmissionSpec,
        payload: Box<GroupCreatePayload>,
    },
    DeleteGroup {
        journal: JournalSubmissionSpec,
        request: Value,
    },
    AddUserToGroup {
        journal: JournalSubmissionSpec,
        payload: Box<AddGroupMemberPayload>,
        rematerialize: Option<Box<GroupCommitRematSpec>>,
    },
    RemoveUserFromGroup {
        journal: JournalSubmissionSpec,
        payload: Box<RemoveGroupMemberPayload>,
        rematerialize: Option<Box<GroupCommitRematSpec>>,
    },
    RevokeGrant {
        container_id: String,
        request: Value,
        retirement_pin: Option<OwnedRetirementPin>,
    },
    UpdateOrgProfile {
        organization_id: String,
        profile_document_id: Option<String>,
    },
    UpdateRosterEntry {
        organization_id: String,
        user_id: String,
        profile_document_id: Option<String>,
    },
    SetRosterTwoFactorRequired {
        organization_id: String,
        user_id: String,
        required: bool,
    },
    LoadPolicyHistory {
        organization_id: String,
        principal_type: String,
        principal_id: String,
        pinned_state_hash: Option<String>,
        grant: Option<String>,
        known_current_state: Option<Value>,
        signers: Vec<PrincipalPolicySignerKey>,
        external_authority: Option<Value>,
        expected_references: Vec<PrincipalHeadRef>,
        stage_id: Option<String>,
    },
    ImportVerifiedUser {
        user_id: String,
        provenance: IdentityPinProvenance,
        expected_signing_key_fingerprint: Option<String>,
        expected_encapsulation_key_fingerprint: Option<String>,
        expected_bundle_fingerprint: Option<String>,
        use_cached_pin: bool,
        pin_only: bool,
    },
    RewrapPrincipalMemberEnvelopes {
        current_member_envelopes: Vec<PrincipalMemberEnvelope>,
        expected_encapsulation_public_key: String,
        targets: Vec<MemberEncryptionTarget>,
        caller_keys: CallerUnwrapKeys,
    },
    VerifyRosterRecipient(Box<VerifyRosterRecipientSpec>),
    FlushPersonalOrgRotation(Box<FlushPersonalOrgRotationSpec>),
}

impl OrgWorkflowSpec {
    pub(crate) const fn requires_session(&self) -> bool {
        !matches!(self, Self::RewrapPrincipalMemberEnvelopes { .. })
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::SyncDataUsage { .. } => "syncDataUsage",
            Self::ListPendingBlobDeletions { .. } => "listPendingBlobDeletions",
            #[cfg(feature = "billing")]
            Self::Billing { .. } => "billing",
            Self::PolicyJournalRecover { .. } => "policyJournalRecover",
            Self::CreateOrganization { .. } | Self::FinalizeOrganizationReplacement { .. } => {
                "createOrganization"
            }
            Self::ProvisionOrganization { .. } => "provisionOrganization",
            Self::LeaveOrganization { .. } => "leaveOrganization",
            Self::ListUserOrganizations => "listUserOrganizations",
            Self::CreateGroup { .. } => "createGroup",
            Self::DeleteGroup { .. } => "deleteGroup",
            Self::AddUserToGroup { .. } => "addUserToGroup",
            Self::RemoveUserFromGroup { .. } => "removeUserFromGroup",
            Self::RevokeGrant { .. } => "revokeGrant",
            Self::UpdateOrgProfile { .. } => "updateOrgProfile",
            Self::UpdateRosterEntry { .. } => "updateRosterEntry",
            Self::SetRosterTwoFactorRequired { .. } => "setRosterTwoFactorRequired",
            Self::LoadPolicyHistory { .. } => "loadPolicyHistory",
            Self::ImportVerifiedUser { .. } => "importVerifiedUser",
            Self::RewrapPrincipalMemberEnvelopes { .. } => "rewrapPrincipalMemberEnvelopes",
            Self::VerifyRosterRecipient(_) => "verifyRosterRecipient",
            Self::FlushPersonalOrgRotation(_) => "flushPersonalOrgRotation",
            Self::UpdateOrganizationMembership { .. } => "updateOrganizationMembership",
        }
    }
}

#[cfg(feature = "billing")]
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

pub(crate) fn parse_journal_scope(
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

#[cfg(not(target_arch = "wasm32"))]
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
        #[cfg(feature = "billing")]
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
        other => parse_extended_org_workflow_spec(other, params),
    }
}

/// Pure-local command: `measureOrgDeviceDataUsage`.
#[cfg(not(target_arch = "wasm32"))]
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
#[cfg(not(target_arch = "wasm32"))]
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
#[cfg(not(target_arch = "wasm32"))]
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
#[cfg(not(target_arch = "wasm32"))]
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
