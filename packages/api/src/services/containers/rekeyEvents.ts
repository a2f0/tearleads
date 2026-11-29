import type { ContainerMutationRequest } from "@tearleads/validators/request";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import { projectionAccessEventTypeSchema } from "../../keyingProjectionRecords";
import { projectionRecord } from "../../keyingProjectionSchemas";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { publishBestEffort } from "../../utils/publishBestEffort";

const bodyEventTypeSchema = projectionRecord({
  eventType: projectionAccessEventTypeSchema,
});

export interface PublishedContainerRekeyEntry {
  readonly ancestorIds?: readonly string[] | undefined;
  readonly request: Pick<ContainerMutationRequest, "body">;
  readonly response: Pick<
    ContainerMutationResponse,
    "containerId" | "parentId" | "updatedAt"
  >;
}

/**
 * Publish `container_mutation_created` hints for inline `container.rekey`
 * mutations committed inside document, container, or attachment workflows.
 */
export async function publishAppliedContainerRekeyEvents(input: {
  readonly containerRekeys: readonly PublishedContainerRekeyEntry[];
  readonly label?: string | undefined;
  readonly origin: { readonly sessionId: string; readonly userId: string };
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
}): Promise<void> {
  const label = input.label ?? "container rekey notification";
  for (const { ancestorIds, request, response } of input.containerRekeys) {
    const parsedBody = bodyEventTypeSchema.safeParse(request.body);
    const eventType = parsedBody.success
      ? parsedBody.data.eventType
      : "container.rekey";
    await publishBestEffort(
      input.publish,
      {
        type: "container_mutation_created",
        ...(ancestorIds === undefined ? {} : { ancestorIds: [...ancestorIds] }),
        containerId: response.containerId,
        eventType,
        origin: input.origin,
        parentId: response.parentId,
        updatedAt: response.updatedAt,
      },
      label,
    );
  }
}
