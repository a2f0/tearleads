import {
  ENGINE_WORKFLOW_POLICIES,
  type EngineWorkflowPolicy,
} from "../sqlite/engine-worker/coLocatedRustEngineWorkflowPolicies";
import type { EngineClientCommand } from "./engineClientTypes";

export type { EngineWorkflowPolicy };

/** An operation that the table does not know runs alone, the safe way. */
function policyIn(
  policies: Readonly<Record<string, EngineWorkflowPolicy>>,
  operation: string,
): EngineWorkflowPolicy {
  // An inherited name such as `toString` is not an operation either.
  const known = Object.hasOwn(policies, operation) && policies[operation];
  return known || "exclusive";
}

/** Policy of the workflow that `command` starts. */
export function workflowPolicyOf(
  command: EngineClientCommand,
): EngineWorkflowPolicy {
  switch (command.method) {
    case "remoteAuthWorkflow":
      return policyIn(
        ENGINE_WORKFLOW_POLICIES[command.method],
        command.input.operation,
      );
    case "remoteBillingWorkflow":
      return policyIn(
        ENGINE_WORKFLOW_POLICIES[command.method],
        command.input.action,
      );
    case "remoteContainerMutation":
      return policyIn(
        ENGINE_WORKFLOW_POLICIES[command.method],
        command.input.operation,
      );
    case "remoteOrgWorkflow":
      return policyIn(
        ENGINE_WORKFLOW_POLICIES[command.method],
        command.input.operation,
      );
    case "remoteRootAdmin":
      return policyIn(
        ENGINE_WORKFLOW_POLICIES[command.method],
        command.input.operation,
      );
    case "remoteRootBillingAdmin":
      return policyIn(
        ENGINE_WORKFLOW_POLICIES[command.method],
        command.input.operation,
      );
    case "syncFetchPurgeProof":
    case "syncListDocumentAttachments":
    case "syncPullDocumentPage":
    case "syncQueryContainerProjections":
      return "concurrent";
    default:
      return "exclusive";
  }
}
