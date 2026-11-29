import type { ContainerMutationResponse } from "@tearleads/validators/response";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { publishBestEffort } from "../../utils/publishBestEffort";

export interface ContainerRekeyHintEntry {
  readonly ancestorIds?: readonly string[] | undefined;
  readonly containerId: string;
  readonly parentId: string | null;
  readonly updatedAt: string;
}

export interface PublishedContainerRekeyEntry {
  readonly ancestorIds?: readonly string[] | undefined;
  readonly response: Pick<
    ContainerMutationResponse,
    "containerId" | "parentId" | "updatedAt"
  >;
}

/**
 * Publish `container_mutation_created` (`container.rekey`) hints for carried
 * or inline container rekeys. A rekey never changes membership or parentage,
 * so it evicts nobody and names no grant recipients.
 */
export async function publishContainerRekeyHints(input: {
  readonly entries: readonly ContainerRekeyHintEntry[];
  readonly label?: string | undefined;
  readonly origin: { readonly sessionId: string; readonly userId: string };
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
}): Promise<void> {
  const label = input.label ?? "container rekey notification";
  for (const entry of input.entries) {
    await publishBestEffort(
      input.publish,
      {
        type: "container_mutation_created",
        ...(entry.ancestorIds === undefined
          ? {}
          : { ancestorIds: [...entry.ancestorIds] }),
        containerId: entry.containerId,
        eventType: "container.rekey",
        origin: input.origin,
        parentId: entry.parentId,
        updatedAt: entry.updatedAt,
      },
      label,
    );
  }
}

/**
 * Publish `container_mutation_created` (`container.rekey`) hints for inline
 * container rekeys committed inside document, container, or attachment
 * workflows.
 */
export async function publishAppliedContainerRekeyEvents(input: {
  readonly containerRekeys: readonly PublishedContainerRekeyEntry[];
  readonly label?: string | undefined;
  readonly origin: { readonly sessionId: string; readonly userId: string };
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
}): Promise<void> {
  await publishContainerRekeyHints({
    entries: input.containerRekeys.map(({ ancestorIds, response }) => ({
      ancestorIds,
      containerId: response.containerId,
      parentId: response.parentId,
      updatedAt: response.updatedAt,
    })),
    label: input.label,
    origin: input.origin,
    publish: input.publish,
  });
}
