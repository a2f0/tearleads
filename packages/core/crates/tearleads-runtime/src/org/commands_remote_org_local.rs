//! Tape-driven organization remote workflow specifications for `remoteOrgWorkflow`.

use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_engine::admin::org_usage::PendingBlobDeletionsQuery;
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageRead;
use tearleads_engine::admin::policy_journal::PrincipalMutationJournalScope;
use tearleads_engine::auth::register::ProvisionedSystemContainerSpec;

use crate::org::commands_remote_org_admission::FlushPersonalOrgRotationSpec;
use crate::org::groups::commands_remote_org_groups_parse::{GroupCommitSpec, OwnedPrincipalSigner};

pub(crate) enum LeaveOrgPayload {
    Withdraw,
    Sign { signer: OwnedPrincipalSigner },
    SignWithEnrolledDevice { user_id: String },
}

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
