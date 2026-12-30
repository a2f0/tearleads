//! Tape-driven organization remote workflow specifications and test-only JSON
//! parameter parsers for `remoteOrgWorkflow`.

#[cfg(test)]
use serde_json::Value;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_engine::admin::org_usage::PendingBlobDeletionsQuery;
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageRead;
#[cfg(test)]
use tearleads_engine::admin::policy_journal::DeviceSignerScope;
use tearleads_engine::admin::policy_journal::PrincipalMutationJournalScope;
use tearleads_engine::auth::register::ProvisionedSystemContainerSpec;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::org::commands_remote_org_admission::FlushPersonalOrgRotationSpec;
use crate::org::commands_remote_org_parse::LeaveOrgPayload;
#[cfg(test)]
use crate::org::commands_remote_org_parse::parse_extended_org_workflow_spec;
use crate::org::groups::commands_remote_org_groups_parse::GroupCommitSpec;
#[cfg(test)]
use crate::remote::remote_tape::{opt_u32, req_b64_bytes};

/// Boxed payload for [`OrgWorkflowSpec::PolicyJournalRecover`].
pub(crate) struct PolicyJournalRecoverSpec {
    pub(crate) scope: PrincipalMutationJournalScope,
    pub(crate) signing_public_key: Vec<u8>,
    pub(crate) read_model_cursor: Option<String>,
}

/// Boxed payload for [`OrgWorkflowSpec::ProvisionOrganization`].
pub(crate) struct ProvisionOrganizationSpec {
    pub(crate) user_id: String,
    pub(crate) organization_profile_name: Option<String>,
    pub(crate) roster_profile_nickname: Option<String>,
    pub(crate) system_containers: Vec<ProvisionedSystemContainerSpec>,
    pub(crate) replaces_organization_id: Option<String>,
    #[cfg(feature = "billing")]
    pub(crate) native_subscription_restore: bool,
}

/// Boxed payload for [`OrgWorkflowSpec::LeaveOrganization`].
pub(crate) struct LeaveOrganizationSpec {
    pub(crate) organization_id: String,
    pub(crate) payload: LeaveOrgPayload,
}

/// Boxed payload for [`OrgWorkflowSpec::ImportVerifiedUser`].
pub(crate) struct ImportVerifiedUserSpec {
    /// Whose policies say who an `observed` user is.
    pub(crate) organization_id: Option<String>,
    pub(crate) user_id: String,
    pub(crate) provenance: IdentityPinProvenance,
    pub(crate) expected_signing_key_fingerprint: Option<String>,
    pub(crate) expected_encapsulation_key_fingerprint: Option<String>,
    pub(crate) expected_bundle_fingerprint: Option<String>,
    pub(crate) use_cached_pin: bool,
    pub(crate) pin_only: bool,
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
    ListAccessiblePendingBlobDeletions {
        organization_id: String,
        query: PendingBlobDeletionsQuery,
    },
    PolicyJournalRecover(Box<PolicyJournalRecoverSpec>),
    ProvisionOrganization(Box<ProvisionOrganizationSpec>),
    FinalizeOrganizationReplacement {
        replaces_organization_id: String,
        user_id: String,
        signer_public_key: Option<Vec<u8>>,
    },
    #[cfg(feature = "billing")]
    CompleteNativeSubscriptionRestore {
        user_id: String,
        organization_id: String,
    },
    LeaveOrganization(Box<LeaveOrganizationSpec>),
    ListUserOrganizations,
    UpdateOrganizationMembership {
        organization_id: String,
        sync_paused: bool,
    },
    GroupCommit(Box<GroupCommitSpec>),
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
    LoadPolicyHistoryPage(Box<PolicyHistoryPageRead>),
    ImportVerifiedUser(Box<ImportVerifiedUserSpec>),
    FlushPersonalOrgRotation(Box<FlushPersonalOrgRotationSpec>),
}

impl OrgWorkflowSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        self.operation().wire_name()
    }
}

#[cfg(test)]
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

/// Parses tape-driven `remoteOrgWorkflow` parameters (operations other than `syncReadModel`).
#[cfg(test)]
pub(crate) fn parse_org_workflow_spec(
    operation: &str,
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    match operation {
        "syncDataUsage" => Ok(OrgWorkflowSpec::SyncDataUsage {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            requester_user_id: req_str(params, "requesterUserId")?.to_owned(),
        }),
        "listPendingBlobDeletions" | "listAccessiblePendingBlobDeletions" => {
            let organization_id = req_str(params, "organizationId")?.to_owned();
            let query = PendingBlobDeletionsQuery {
                cursor: opt_str(params, "cursor")?.map(str::to_owned),
                limit: opt_u32(params, "limit")?,
            };
            Ok(if operation == "listAccessiblePendingBlobDeletions" {
                OrgWorkflowSpec::ListAccessiblePendingBlobDeletions {
                    organization_id,
                    query,
                }
            } else {
                OrgWorkflowSpec::ListPendingBlobDeletions {
                    organization_id,
                    query,
                }
            })
        }
        "policyJournalRecover" => Ok(OrgWorkflowSpec::PolicyJournalRecover(Box::new(
            PolicyJournalRecoverSpec {
                scope: parse_journal_scope(params)?,
                signing_public_key: req_b64_bytes(params, "signingPublicKeyBase64")?,
                read_model_cursor: opt_str(params, "readModelCursor")?.map(str::to_owned),
            },
        ))),
        other => parse_extended_org_workflow_spec(other, params),
    }
}
