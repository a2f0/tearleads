import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
  WriterProjectionListing,
} from "@tearleads/validators/response";
import type { RemoteContainerHydrationState } from "../types";

/** A projection fetched ahead of sequential verification. */
export interface PrefetchedDestinationProjection {
  readonly metadataDocument?: DocumentWriterProjectionResponse | undefined;
  readonly projection: ContainerWriterProjectionResponse | null;
}

const DESTINATION_PREFETCH_CONCURRENCY = 4;

/**
 * Fetch the writer projections (and bound metadata document projections) of
 * newly discovered folders in bounded batches of up to 32 via
 * `POST /containers/writer-projections/query` (`includeMetadataDocument: true`),
 * falling back to bounded-concurrency singular reads only when a test mock
 * omits the batch method. Verification stays sequential and primes the metadata
 * document projection only after authenticating the container's signed role.
 */
export async function prefetchDestinationProjections(input: {
  containers: ReadonlyArray<{ readonly id: string } & WriterProjectionListing>;
  isCurrent?: (() => boolean) | undefined;
  runtime: RemoteContainerHydrationState["runtime"];
}): Promise<ReadonlyMap<string, PrefetchedDestinationProjection>> {
  const prefetched = new Map<string, PrefetchedDestinationProjection>();
  if (input.containers.length === 0 || input.isCurrent?.() === false) {
    return prefetched;
  }
  const queryBatch = input.runtime.apiClient.queryContainerWriterProjections;
  if (queryBatch) {
    try {
      const results = await queryBatch(
        input.containers.map((container) => ({
          id: container.id,
          listing: {
            organizationId: container.organizationId,
            parentId: container.parentId,
          },
        })),
        {
          includeMetadataDocument: true,
          reportErrors: false,
          stillCurrent: input.isCurrent,
        },
      );
      for (const [id, item] of results) {
        if ("projection" in item) {
          prefetched.set(id, {
            metadataDocument: item.metadataDocument,
            projection: item.projection,
          });
        }
      }
    } catch {
      // Verification refetches any uncached folder and reports the failure.
    }
    return prefetched;
  }

  const pending = [...input.containers];
  const fetchNext = async (): Promise<void> => {
    for (
      let container = pending.shift();
      container !== undefined && input.isCurrent?.() !== false;
      container = pending.shift()
    ) {
      try {
        prefetched.set(container.id, {
          projection:
            await input.runtime.apiClient.getContainerWriterProjection(
              container.id,
              {
                listing: {
                  organizationId: container.organizationId,
                  parentId: container.parentId,
                },
              },
            ),
        });
      } catch {
        // Verification refetches this folder and reports the failure.
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(DESTINATION_PREFETCH_CONCURRENCY, pending.length) },
      fetchNext,
    ),
  );
  return prefetched;
}
