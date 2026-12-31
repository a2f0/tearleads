//! Every remote operation and how it may run.
//!
//! One row per operation: its name on the wire and its
//! [`WorkflowExecutionPolicy`]. A row without a policy does not compile, and each
//! parsed spec maps to its operation in a match without wildcards, so a new
//! operation cannot run before someone decided how. `tests_remote_operations`
//! keeps the same rows in `workflow-policies.json`, which the client SDK's own
//! table is tested against.

#![deny(
    clippy::wildcard_enum_match_arm,
    clippy::match_wildcard_for_single_variants
)]

use tearleads_client::ports::StoragePort;
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy as Policy;
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::shared_org_rotation::ROTATION_OPERATION;
use tearleads_engine::auth::device_management::DeviceFieldUpdate;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};

use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::containers::commands_container_delete_purge::ContainerDeletePurgeSpec;
use crate::containers::commands_remote_containers::{ContainerMutationOp, ContainerMutationSpec};
use crate::org::commands_remote_org::OrgWorkflowSpec;
#[cfg(feature = "billing")]
use crate::org::commands_remote_org_billing::{
    OrgBillingOp, RootBillingAdminOp, RootBillingAdminSpec,
};
use crate::org::commands_remote_root::{RootAdminOp, RootAdminSpec};
use crate::org::groups::commands_remote_org_groups_parse::RequestedGroupChange;
use crate::remote::remote_tape::RemoteTapeSpec;

const LOCAL: Policy = Policy::LocalOnly;
const PREEMPT: Policy = Policy::PreemptAll;
/// Reads and reports, keeping nothing.
const READ: Policy = Policy::ForegroundConcurrent {
    requires_session: true,
    stores_rows: false,
};
/// Reads and keeps the verified answer in local rows.
const READ_AND_STORE: Policy = Policy::ForegroundConcurrent {
    requires_session: true,
    stores_rows: true,
};
/// Works before sign-in and touches no synced state.
const SIGNED_OUT_READ: Policy = Policy::ForegroundConcurrent {
    requires_session: false,
    stores_rows: false,
};
const EXCLUSIVE: Policy = Policy::ForegroundExclusive {
    requires_session: true,
};
/// Signs in, so it needs no session and runs alone.
const SIGN_IN: Policy = Policy::ForegroundExclusive {
    requires_session: false,
};

macro_rules! remote_operations {
    ($(#[$meta:meta])* $name:ident ($kind:literal) {
        $($variant:ident = $wire:literal => $policy:expr,)+
    }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub(crate) enum $name {
            $($variant,)+
        }

        impl $name {
            #[cfg(test)]
            pub(crate) const KIND: &'static str = $kind;
            #[cfg(test)]
            pub(crate) const ALL: &'static [Self] = &[$(Self::$variant,)+];

            #[allow(dead_code, reason = "only the tests name some operations")]
            pub(crate) const fn wire_name(self) -> &'static str {
                match self {
                    $(Self::$variant => $wire,)+
                }
            }

            pub(crate) const fn policy(self) -> Policy {
                match self {
                    $(Self::$variant => $policy,)+
                }
            }
        }
    };
}

/// What a security incident calls the workflow `operation`.
pub(crate) fn incident_operation(operation: &'static str) -> &'static str {
    match operation {
        "revokeGrant" | "revoke" => "principal.grant.revoke",
        "setGrant" | "share" => "principal.grant.create",
        "flushPersonalOrgRotation" => ROTATION_OPERATION,
        "syncReadModel" => "principal.policy.recover",
        other => other,
    }
}

remote_operations! {
    AuthOperation("remoteAuthWorkflow") {
        Login = "login" => SIGN_IN,
        Logout = "logout" => PREEMPT,
        StartDevicePairing = "startDevicePairing" => SIGNED_OUT_READ,
        PollDevicePairingStatus = "pollDevicePairingStatus" => SIGNED_OUT_READ,
        CancelDevicePairing = "cancelDevicePairing" => SIGNED_OUT_READ,
        ExportPairingSession = "exportPairingSession" => LOCAL,
        FinishDevicePairing = "finishDevicePairing" => SIGN_IN,
        InspectDevicePairing = "inspectDevicePairing" => READ,
        ApproveDevicePairing = "approveDevicePairing" => EXCLUSIVE,
        RecoverWithSeedPhrase = "recoverWithSeedPhrase" => SIGN_IN,
        Register = "register" => SIGN_IN,
        EnrollDevice = "enrollDevice" => EXCLUSIVE,
        ListDevices = "listDevices" => READ_AND_STORE,
        RenameDevice = "renameDevice" => EXCLUSIVE,
        UpdateDeviceDescriptor = "updateDeviceDescriptor" => EXCLUSIVE,
        RemoveDevice = "removeDevice" => EXCLUSIVE,
        TwoFactorStatus = "twoFactorStatus" => READ,
        TwoFactorSetup = "twoFactorSetup" => EXCLUSIVE,
        TwoFactorEnable = "twoFactorEnable" => EXCLUSIVE,
        TwoFactorDisable = "twoFactorDisable" => EXCLUSIVE,
        TwoFactorRegenerateRecoveryCodes = "twoFactorRegenerateRecoveryCodes" => EXCLUSIVE,
        ListSessions = "listSessions" => READ,
        RevokeSession = "revokeSession" => EXCLUSIVE,
    }
}

remote_operations! {
    OrgOperation("remoteOrgWorkflow") {
        SyncReadModel = "syncReadModel" => READ_AND_STORE,
        SyncDataUsage = "syncDataUsage" => READ_AND_STORE,
        ListPendingBlobDeletions = "listPendingBlobDeletions" => READ,
        ListAccessiblePendingBlobDeletions = "listAccessiblePendingBlobDeletions" => READ,
        PolicyJournalRecover = "policyJournalRecover" => EXCLUSIVE,
        CreateOrganization = "createOrganization" => EXCLUSIVE,
        ProvisionOrganization = "provisionOrganization" => EXCLUSIVE,
        LeaveOrganization = "leaveOrganization" => EXCLUSIVE,
        ListUserOrganizations = "listUserOrganizations" => READ_AND_STORE,
        UpdateOrganizationMembership = "updateOrganizationMembership" => EXCLUSIVE,
        CreateGroup = "createGroup" => EXCLUSIVE,
        DeleteGroup = "deleteGroup" => EXCLUSIVE,
        AddUserToGroup = "addUserToGroup" => EXCLUSIVE,
        RemoveUserFromGroup = "removeUserFromGroup" => EXCLUSIVE,
        SetGrant = "setGrant" => EXCLUSIVE,
        RevokeGrant = "revokeGrant" => EXCLUSIVE,
        UpdateOrgProfile = "updateOrgProfile" => EXCLUSIVE,
        UpdateRosterEntry = "updateRosterEntry" => EXCLUSIVE,
        SetRosterTwoFactorRequired = "setRosterTwoFactorRequired" => EXCLUSIVE,
        LoadPolicyHistoryPage = "loadPolicyHistoryPage" => READ_AND_STORE,
        ImportVerifiedUser = "importVerifiedUser" => READ_AND_STORE,
        FlushPersonalOrgRotation = "flushPersonalOrgRotation" => EXCLUSIVE,
    }
}

remote_operations! {
    ContainerOperation("remoteContainerMutation") {
        Share = "share" => EXCLUSIVE,
        Revoke = "revoke" => EXCLUSIVE,
        VerifyDocumentHistory = "verifyDocumentHistory" => READ_AND_STORE,
        ExportDocumentProvenance = "exportDocumentProvenance" => READ_AND_STORE,
        // Verified folder, document, and recovery operations.
        ReadFolderAccess = "readFolderAccess" => READ_AND_STORE,
        ReadDocumentAccess = "readDocumentAccess" => READ_AND_STORE,
        // Queues files for upload as it goes, which attachment sync may be doing.
        RecoverDetachedAttachments = "recoverDetachedAttachments" => EXCLUSIVE,
    }
}

remote_operations! {
    DeletePurgeOperation("containerDeletePurge") {
        DeleteContainer = "deleteContainer" => EXCLUSIVE,
        PurgeContainer = "purgeContainer" => EXCLUSIVE,
        EmptyTrash = "emptyTrash" => EXCLUSIVE,
        PurgeDocument = "purgeDocument" => EXCLUSIVE,
    }
}

remote_operations! {
    RootOperation("remoteRootAdmin") {
        ListIdentities = "listIdentities" => READ,
        GetIdentity = "getIdentity" => READ,
        ListIdentityOrganizations = "listIdentityOrganizations" => READ,
        ListOrganizations = "listOrganizations" => READ,
        GetOrganization = "getOrganization" => READ,
        ListOrganizationIdentities = "listOrganizationIdentities" => READ,
        GetOrganizationDataUsage = "getOrganizationDataUsage" => READ,
        ListDataUsageReport = "listDataUsageReport" => READ,
        ListPendingBlobDeletions = "listPendingBlobDeletions" => READ,
        GetOpsHealthReport = "getOpsHealthReport" => READ,
        ListJobs = "listJobs" => READ,
        ListJobRuns = "listJobRuns" => READ,
        GetJobRun = "getJobRun" => READ,
        ListAuditEvents = "listAuditEvents" => READ,
        SuspendIdentity = "suspendIdentity" => EXCLUSIVE,
        LiftIdentitySuspension = "liftIdentitySuspension" => EXCLUSIVE,
    }
}

impl AuthWorkflowSpec {
    pub(crate) const fn operation(&self) -> AuthOperation {
        match self {
            Self::Login(_) => AuthOperation::Login,
            Self::Logout => AuthOperation::Logout,
            Self::StartDevicePairing { .. } => AuthOperation::StartDevicePairing,
            Self::PollDevicePairingStatus { .. } => AuthOperation::PollDevicePairingStatus,
            Self::CancelDevicePairing { .. } => AuthOperation::CancelDevicePairing,
            Self::ExportPairingSession { .. } => AuthOperation::ExportPairingSession,
            Self::FinishDevicePairing(_) => AuthOperation::FinishDevicePairing,
            Self::InspectDevicePairing { .. } => AuthOperation::InspectDevicePairing,
            Self::ApproveDevicePairing(_) => AuthOperation::ApproveDevicePairing,
            Self::RecoverWithSeedPhrase(_) => AuthOperation::RecoverWithSeedPhrase,
            Self::Register(_) => AuthOperation::Register,
            Self::EnrollDevice(_) => AuthOperation::EnrollDevice,
            Self::ListDevices(_) => AuthOperation::ListDevices,
            Self::UpdateDeviceField(spec) => match &spec.update {
                DeviceFieldUpdate::Label(_) => AuthOperation::RenameDevice,
                DeviceFieldUpdate::Descriptor(_) => AuthOperation::UpdateDeviceDescriptor,
            },
            Self::RemoveDevice(_) => AuthOperation::RemoveDevice,
            Self::TwoFactorStatus => AuthOperation::TwoFactorStatus,
            Self::TwoFactorSetup { .. } => AuthOperation::TwoFactorSetup,
            Self::TwoFactorEnable(_) => AuthOperation::TwoFactorEnable,
            Self::TwoFactorDisable { .. } => AuthOperation::TwoFactorDisable,
            Self::TwoFactorRegenerateRecoveryCodes { .. } => {
                AuthOperation::TwoFactorRegenerateRecoveryCodes
            }
            Self::ListSessions => AuthOperation::ListSessions,
            Self::RevokeSession { .. } => AuthOperation::RevokeSession,
        }
    }
}

impl OrgWorkflowSpec {
    pub(crate) const fn operation(&self) -> OrgOperation {
        match self {
            Self::SyncDataUsage { .. } => OrgOperation::SyncDataUsage,
            Self::ListPendingBlobDeletions { .. } => OrgOperation::ListPendingBlobDeletions,
            Self::ListAccessiblePendingBlobDeletions { .. } => {
                OrgOperation::ListAccessiblePendingBlobDeletions
            }
            Self::PolicyJournalRecover(_) => OrgOperation::PolicyJournalRecover,
            Self::FinalizeOrganizationReplacement { .. } => OrgOperation::CreateOrganization,
            #[cfg(feature = "billing")]
            Self::CompleteNativeSubscriptionRestore { .. } => OrgOperation::CreateOrganization,
            Self::ProvisionOrganization(_) => OrgOperation::ProvisionOrganization,
            Self::LeaveOrganization(_) => OrgOperation::LeaveOrganization,
            Self::ListUserOrganizations => OrgOperation::ListUserOrganizations,
            Self::UpdateOrganizationMembership { .. } => OrgOperation::UpdateOrganizationMembership,
            Self::GroupCommit(spec) => match &spec.change {
                RequestedGroupChange::Create { .. } => OrgOperation::CreateGroup,
                RequestedGroupChange::AddUser { .. } => OrgOperation::AddUserToGroup,
                RequestedGroupChange::Edit(change) => match change {
                    GroupCommitChange::Create { .. } => OrgOperation::CreateGroup,
                    GroupCommitChange::Delete => OrgOperation::DeleteGroup,
                    GroupCommitChange::AddUser { .. } => OrgOperation::AddUserToGroup,
                    GroupCommitChange::RemoveUser { .. } => OrgOperation::RemoveUserFromGroup,
                    GroupCommitChange::SetGrant(_) => OrgOperation::SetGrant,
                    GroupCommitChange::RevokeGrant { .. } => OrgOperation::RevokeGrant,
                },
            },
            Self::UpdateOrgProfile { .. } => OrgOperation::UpdateOrgProfile,
            Self::UpdateRosterEntry { .. } => OrgOperation::UpdateRosterEntry,
            Self::SetRosterTwoFactorRequired { .. } => OrgOperation::SetRosterTwoFactorRequired,
            Self::LoadPolicyHistoryPage(_) => OrgOperation::LoadPolicyHistoryPage,
            Self::ImportVerifiedUser(_) => OrgOperation::ImportVerifiedUser,
            Self::FlushPersonalOrgRotation(_) => OrgOperation::FlushPersonalOrgRotation,
        }
    }
}

impl ContainerMutationSpec {
    pub(crate) const fn operation(&self) -> ContainerOperation {
        match &self.op {
            ContainerMutationOp::ShareWithPerson { .. }
            | ContainerMutationOp::ShareWithGroup { .. } => ContainerOperation::Share,
            ContainerMutationOp::Revoke { .. } => ContainerOperation::Revoke,
        }
    }
}

impl ContainerDeletePurgeSpec {
    pub(crate) const fn operation(&self) -> DeletePurgeOperation {
        match self {
            Self::Delete { .. } => DeletePurgeOperation::DeleteContainer,
            Self::PurgeTree(run) if !run.selection().keeps_root() => {
                DeletePurgeOperation::PurgeContainer
            }
            Self::PurgeTree(_) => DeletePurgeOperation::EmptyTrash,
            Self::PurgeDocument { .. } => DeletePurgeOperation::PurgeDocument,
        }
    }
}

impl RootAdminSpec {
    pub(crate) const fn operation(&self) -> RootOperation {
        match &self.op {
            RootAdminOp::ListIdentities(_) => RootOperation::ListIdentities,
            RootAdminOp::GetIdentity { .. } => RootOperation::GetIdentity,
            RootAdminOp::ListIdentityOrganizations { .. } => {
                RootOperation::ListIdentityOrganizations
            }
            RootAdminOp::ListOrganizations(_) => RootOperation::ListOrganizations,
            RootAdminOp::GetOrganization { .. } => RootOperation::GetOrganization,
            RootAdminOp::ListOrganizationIdentities { .. } => {
                RootOperation::ListOrganizationIdentities
            }
            RootAdminOp::GetOrganizationDataUsage { .. } => RootOperation::GetOrganizationDataUsage,
            RootAdminOp::ListDataUsageReport(_) => RootOperation::ListDataUsageReport,
            RootAdminOp::ListPendingBlobDeletions(_) => RootOperation::ListPendingBlobDeletions,
            RootAdminOp::GetOpsHealthReport => RootOperation::GetOpsHealthReport,
            RootAdminOp::ListJobs => RootOperation::ListJobs,
            RootAdminOp::ListJobRuns { .. } => RootOperation::ListJobRuns,
            RootAdminOp::GetJobRun { .. } => RootOperation::GetJobRun,
            RootAdminOp::ListAuditEvents(_) => RootOperation::ListAuditEvents,
            RootAdminOp::SuspendIdentity { .. } => RootOperation::SuspendIdentity,
            RootAdminOp::LiftIdentitySuspension { .. } => RootOperation::LiftIdentitySuspension,
        }
    }
}

/// Policy of a `/root/*` operation. Anyone but the root identity is refused
/// before a request is built, so that refusal waits for nothing.
const fn root_policy(is_root: bool, policy: Policy) -> Policy {
    if is_root { policy } else { LOCAL }
}

impl RemoteTapeSpec {
    /// How this workflow may run.
    pub(crate) const fn execution_policy(&self) -> Policy {
        match self {
            Self::ContainerMutation(spec) => spec.operation().policy(),
            Self::ContainerDeletePurge(spec) => spec.operation().policy(),
            Self::AuthWorkflow(spec) => spec.operation().policy(),
            Self::OrgWorkflow(spec) => spec.operation().policy(),
            Self::RootAdmin(spec) => root_policy(spec.is_root, spec.operation().policy()),
            #[cfg(feature = "billing")]
            Self::BillingWorkflow(spec) => spec.action.operation().policy(),
            #[cfg(feature = "billing")]
            Self::RootBillingAdmin(spec) => root_policy(spec.is_root, spec.operation().policy()),
        }
    }
}

#[cfg(feature = "billing")]
mod billing {
    use super::{EXCLUSIVE, OrgBillingOp, Policy, READ, RootBillingAdminOp, RootBillingAdminSpec};

    remote_operations! {
        BillingOperation("remoteBillingWorkflow") {
            GetStatus = "getStatus" => READ,
            GetHistory = "getHistory" => READ,
            GetManagementUrl = "getManagementUrl" => READ,
            CheckNativeEligibility = "checkNativeEligibility" => READ,
            StartTrial = "startTrial" => EXCLUSIVE,
            ClaimNativeSubscription = "claimNativeSubscription" => EXCLUSIVE,
            GetStripeOptions = "getStripeOptions" => READ,
            CreateStripeCheckout = "createStripeCheckout" => EXCLUSIVE,
            CreateStripeCheckoutSession = "createStripeCheckoutSession" => EXCLUSIVE,
            CancelStripeSubscription = "cancelStripeSubscription" => EXCLUSIVE,
            ChangeStripePlan = "changeStripePlan" => EXCLUSIVE,
        }
    }

    remote_operations! {
        RootBillingOperation("remoteRootBillingAdmin") {
            ListOrganizationRevenuecatEvents = "listOrganizationRevenuecatEvents" => READ,
            ListRevenuecatEventsReport = "listRevenuecatEventsReport" => READ,
        }
    }

    impl OrgBillingOp {
        pub(crate) const fn operation(&self) -> BillingOperation {
            match self {
                Self::GetStatus => BillingOperation::GetStatus,
                Self::GetHistory => BillingOperation::GetHistory,
                Self::GetManagementUrl => BillingOperation::GetManagementUrl,
                Self::CheckNativeEligibility { .. } => BillingOperation::CheckNativeEligibility,
                Self::StartTrial => BillingOperation::StartTrial,
                Self::ClaimNativeSubscription { .. } => BillingOperation::ClaimNativeSubscription,
                Self::GetStripeOptions => BillingOperation::GetStripeOptions,
                Self::CreateStripeCheckout { .. } => BillingOperation::CreateStripeCheckout,
                Self::CreateStripeCheckoutSession { .. } => {
                    BillingOperation::CreateStripeCheckoutSession
                }
                Self::CancelStripeSubscription => BillingOperation::CancelStripeSubscription,
                Self::ChangeStripePlan { .. } => BillingOperation::ChangeStripePlan,
            }
        }
    }

    impl RootBillingAdminSpec {
        pub(crate) const fn operation(&self) -> RootBillingOperation {
            match &self.op {
                RootBillingAdminOp::ListOrganizationRevenuecatEvents { .. } => {
                    RootBillingOperation::ListOrganizationRevenuecatEvents
                }
                RootBillingAdminOp::ListRevenuecatEventsReport { .. } => {
                    RootBillingOperation::ListRevenuecatEventsReport
                }
            }
        }
    }
}

#[cfg(all(test, feature = "billing"))]
pub(crate) use billing::{BillingOperation, RootBillingOperation};

/// Records a keying refusal of a remote workflow as a security incident.
pub(crate) fn record_workflow_keying_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: &RemoteTapeSpec,
    err: &SyncError,
    now_iso: &str,
) {
    record_keying_security_incident(
        storage,
        &KeyingIncidentSubject::principal(
            Some(api_origin),
            incident_operation(spec.operation_name()),
        ),
        err,
        now_iso,
    );
}
