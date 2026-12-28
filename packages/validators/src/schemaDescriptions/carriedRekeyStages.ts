import { describeSchema } from "../jsonSchemaAnnotations";
import {
  CarriedRekeyStageChunkEntrySchema,
  CarriedRekeyStageTargetKindSchema,
  CreateCarriedRekeyStageForContainerRotationRequestSchema,
  CreateCarriedRekeyStageForPrincipalPolicyRequestSchema,
  CreateCarriedRekeyStageRequestSchema,
  UploadCarriedRekeyStageChunkRequestSchema,
} from "../request";
import {
  CarriedRekeyStageConflictErrorCodeSchema,
  CarriedRekeyStageConflictErrorResponseSchema,
  CarriedRekeyStageFailureResponseSchema,
  CarriedRekeyStageNotFoundErrorResponseSchema,
  CarriedRekeyStageStatusResponseSchema,
} from "../response";

describeSchema(
  CarriedRekeyStageTargetKindSchema,
  "Committing mutation kind that promotes a carried-rekey stage: `container_rotation` or `principal_policy`.",
);

describeSchema(
  CreateCarriedRekeyStageForContainerRotationRequestSchema,
  "Opens a carried-rekey stage bound to a primary container rotation (`revoke`, `rekey`, or `move`).",
  {
    expectedContainerIds:
      "Ordered parent-first list of descendant container ids the stage will commit (1 to 1,024 unique ids).",
    organizationId: "Organization that owns the rotated subtree.",
    targetContainerId:
      "Primary container id rotated by the committing request.",
    targetKind: "Fixed literal `container_rotation`.",
  },
);

describeSchema(
  CreateCarriedRekeyStageForPrincipalPolicyRequestSchema,
  "Opens a carried-rekey stage bound to a group principal policy rematerialization.",
  {
    expectedContainerIds:
      "Ordered parent-first list of carried descendant container ids the stage will commit (1 to 1,024 unique ids).",
    organizationId: "Organization that owns the group and carried subtree.",
    targetKind: "Fixed literal `principal_policy`.",
    targetPrincipalId:
      "Group principal id whose policy commit will promote this stage.",
  },
);

describeSchema(
  CreateCarriedRekeyStageRequestSchema,
  "Request body opening an uncommitted carried descendant rekey stage bound to either a container rotation or a group policy rematerialization.",
);

describeSchema(
  CarriedRekeyStageChunkEntrySchema,
  "One signed descendant `container.rekey` mutation staged under a carried-rekey stage.",
  {
    containerId: "Descendant container id updated by `request`.",
    request:
      "Complete signed `container.rekey` mutation payload to promote atomically.",
  },
);

describeSchema(
  UploadCarriedRekeyStageChunkRequestSchema,
  "Idempotent chunk upload or parent-first re-sign batch of 1 to 64 staged descendant rekeys.",
  {
    entries: "Unique staged descendant rekey entries in this chunk.",
  },
);

describeSchema(
  CarriedRekeyStageConflictErrorCodeSchema,
  "Coded 409 conflict tag for carried-rekey stage lifecycle and promotion refusals.",
);

describeSchema(
  CarriedRekeyStageStatusResponseSchema,
  "Current upload progress, parent-first staleness set, and expiration of an uncommitted carried-rekey stage.",
  {
    expectedContainerIds:
      "Ordered parent-first descendant container ids declared when the stage opened.",
    expiresAt: "ISO-8601 expiration timestamp of the uncommitted stage.",
    missingContainerIds:
      "Expected descendant container ids not yet uploaded, parent-first.",
    organizationId: "Organization namespace of the stage.",
    stageId: "Stable stage id passed to chunk uploads and committing requests.",
    stagedContainerIds:
      "Uploaded descendant container ids currently held in the stage, parent-first.",
    staleContainerIds:
      "Staged descendant container ids invalidated by concurrent head, policy, device-state, or parent re-sign changes, parent-first.",
    targetContainerId:
      "Bound primary container id when `targetKind` is `container_rotation`, otherwise null.",
    targetKind: "Committing mutation kind bound to this stage.",
    targetPrincipalId:
      "Bound group principal id when `targetKind` is `principal_policy`, otherwise null.",
  },
);

describeSchema(
  CarriedRekeyStageNotFoundErrorResponseSchema,
  "404 error returned when a carried-rekey stage does not exist or belongs to another user.",
  {
    code: "Fixed literal `carried_rekey_stage_not_found`.",
    error: "Human-readable error detail.",
  },
);

describeSchema(
  CarriedRekeyStageConflictErrorResponseSchema,
  "Coded 409 conflict returned when a carried-rekey stage is expired, incomplete, stale, target-mismatched, or exceeds the per-user (4) or per-organization (8) active stage limit.",
  {
    code: "Machine-readable stage conflict code.",
    error: "Human-readable conflict detail.",
    missingContainerIds:
      "Parent-first missing container ids when `code` is `carried_rekey_stage_incomplete`.",
    staleContainerIds:
      "Parent-first stale container ids (including cascading staged descendants) when `code` is `carried_rekey_stage_stale`.",
  },
);

describeSchema(
  CarriedRekeyStageFailureResponseSchema,
  "409 conflict returned by carried-rekey stage routes: either a coded stage conflict or an uncoded conflict (such as an organization being purged or an invalid target projection state).",
);
