import {
  ENGINE_WORKFLOW_POLICIES,
  type EngineWorkflowPolicy,
} from "../sqlite/engine-worker/coLocatedRustEngineWorkflowPolicies";
import type { EngineClientCommand } from "./engineClientTypes";

export type { EngineWorkflowPolicy };

/** Policy of the workflow that `command` starts. */
export function workflowPolicyOf(
  command: EngineClientCommand,
): EngineWorkflowPolicy {
  switch (command.method) {
    case "remoteAuthWorkflow":
      return ENGINE_WORKFLOW_POLICIES[command.method][command.input.operation];
    case "remoteBillingWorkflow":
      return ENGINE_WORKFLOW_POLICIES[command.method][command.input.action];
    case "remoteContainerMutation":
      return ENGINE_WORKFLOW_POLICIES[command.method][command.input.operation];
    case "remoteOrgWorkflow":
      return ENGINE_WORKFLOW_POLICIES[command.method][command.input.operation];
    case "remoteRootAdmin":
      return ENGINE_WORKFLOW_POLICIES[command.method][command.input.operation];
    case "remoteRootBillingAdmin":
      return ENGINE_WORKFLOW_POLICIES[command.method][command.input.operation];
    case "syncFetchPurgeProof":
    case "syncListDocumentAttachments":
    case "syncPullDocumentPage":
    case "syncQueryContainerProjections":
      return "concurrent";
    default:
      return "exclusive";
  }
}
