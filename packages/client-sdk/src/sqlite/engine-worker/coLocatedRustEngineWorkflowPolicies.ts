import type {
  EngineRemoteBillingWorkflowInput,
  EngineRemoteRootBillingAdminInput,
} from "@tearleads/core/engine-billing";
import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteContainerMutationInput,
  EngineRemoteOrgWorkflowInput,
  EngineRemoteRootAdminInput,
} from "@tearleads/core/engine-wasm";

/**
 * How the engine lets a workflow run, and so how the SDK waits for it:
 *
 * - `local` sends no request and never waits.
 * - `concurrent` reads beside background sync and other reads.
 * - `exclusive` runs alone, so callers queue for it.
 * - `preempt` signs out and cancels the rest.
 */
export type EngineWorkflowPolicy =
  | "concurrent"
  | "exclusive"
  | "local"
  | "preempt";

interface OperationsByMethod {
  readonly remoteAuthWorkflow: EngineRemoteAuthWorkflowInput["operation"];
  readonly remoteBillingWorkflow: EngineRemoteBillingWorkflowInput["action"];
  readonly remoteContainerMutation: EngineRemoteContainerMutationInput["operation"];
  readonly remoteOrgWorkflow: EngineRemoteOrgWorkflowInput["operation"];
  readonly remoteRootAdmin: EngineRemoteRootAdminInput["operation"];
  readonly remoteRootBillingAdmin: EngineRemoteRootBillingAdminInput["operation"];
}

/**
 * Policy of every remote operation. The engine's own table in
 * `workflow-policies.json` is the authority: a test compares the two, and an
 * operation missing here does not compile.
 */
export const ENGINE_WORKFLOW_POLICIES: {
  readonly [TMethod in keyof OperationsByMethod]: Readonly<
    Record<OperationsByMethod[TMethod], EngineWorkflowPolicy>
  >;
} = {
  remoteAuthWorkflow: {
    approveDevicePairing: "exclusive",
    cancelDevicePairing: "concurrent",
    deviceStateRead: "concurrent",
    enrollDevice: "exclusive",
    exportPairingSession: "local",
    finishDevicePairing: "exclusive",
    inspectDevicePairing: "concurrent",
    listDevices: "concurrent",
    listSessions: "concurrent",
    login: "exclusive",
    logout: "preempt",
    pollDevicePairingStatus: "concurrent",
    recoverWithSeedPhrase: "exclusive",
    register: "exclusive",
    removeDevice: "exclusive",
    renameDevice: "exclusive",
    revokeSession: "exclusive",
    rotateDeviceKeyEpoch: "exclusive",
    startDevicePairing: "concurrent",
    twoFactorDisable: "exclusive",
    twoFactorEnable: "exclusive",
    twoFactorRegenerateRecoveryCodes: "exclusive",
    twoFactorSetup: "exclusive",
    twoFactorStatus: "concurrent",
    updateDeviceDescriptor: "exclusive",
  },
  remoteBillingWorkflow: {
    cancelStripeSubscription: "exclusive",
    changeStripePlan: "exclusive",
    checkNativeEligibility: "concurrent",
    claimNativeSubscription: "exclusive",
    createStripeCheckout: "exclusive",
    createStripeCheckoutSession: "exclusive",
    getHistory: "concurrent",
    getManagementUrl: "concurrent",
    getStatus: "concurrent",
    getStripeOptions: "concurrent",
    startTrial: "exclusive",
  },
  remoteContainerMutation: {
    create: "exclusive",
    move: "exclusive",
    recoverDetachedAttachments: "exclusive",
    rekey: "exclusive",
    revoke: "exclusive",
    share: "exclusive",
    verifyDocumentHistory: "concurrent",
  },
  remoteOrgWorkflow: {
    addUserToGroup: "exclusive",
    createGroup: "exclusive",
    createOrganization: "exclusive",
    deleteGroup: "exclusive",
    flushPersonalOrgRotation: "exclusive",
    importVerifiedUser: "concurrent",
    leaveOrganization: "exclusive",
    listPendingBlobDeletions: "concurrent",
    listUserOrganizations: "concurrent",
    loadPolicyHistory: "concurrent",
    loadPolicyHistoryPage: "concurrent",
    policyJournalRecover: "exclusive",
    provisionOrganization: "exclusive",
    removeUserFromGroup: "exclusive",
    revokeGrant: "exclusive",
    setGrant: "exclusive",
    setRosterTwoFactorRequired: "exclusive",
    syncDataUsage: "concurrent",
    syncReadModel: "concurrent",
    updateOrgProfile: "exclusive",
    updateOrganizationMembership: "exclusive",
    updateRosterEntry: "exclusive",
    verifyRosterRecipient: "concurrent",
  },
  remoteRootAdmin: {
    getIdentity: "concurrent",
    getJobRun: "concurrent",
    getOpsHealthReport: "concurrent",
    getOrganization: "concurrent",
    getOrganizationDataUsage: "concurrent",
    liftIdentitySuspension: "exclusive",
    listAuditEvents: "concurrent",
    listDataUsageReport: "concurrent",
    listIdentities: "concurrent",
    listIdentityOrganizations: "concurrent",
    listJobRuns: "concurrent",
    listJobs: "concurrent",
    listOrganizationIdentities: "concurrent",
    listOrganizations: "concurrent",
    listPendingBlobDeletions: "concurrent",
    suspendIdentity: "exclusive",
  },
  remoteRootBillingAdmin: {
    listOrganizationRevenuecatEvents: "concurrent",
    listRevenuecatEventsReport: "concurrent",
  },
};
