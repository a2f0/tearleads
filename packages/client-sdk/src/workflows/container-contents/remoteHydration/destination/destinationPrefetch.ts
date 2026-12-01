import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
  WriterProjectionListing,
} from "@tearleads/validators/response";
import type { RemoteContainerHydrationState } from "../types";

/** A projection fetched ahead of sequential verification. */
export interface PrefetchedDestinationProjection {
  readonly isContainerCurrent?: (() => boolean) | undefined;
  readonly isMetadataCurrent?: (() => boolean) | undefined;
  readonly metadataDocument?: DocumentWriterProjectionResponse | undefined;
  readonly projection: ContainerWriterProjectionResponse | null;
}

const DESTINATION_PREFETCH_CONCURRENCY = 4;

export type DestinationPrefetchTarget =
  | ({ readonly id: string } & WriterProjectionListing & {
        readonly stored?: false | undefined;
      })
  | {
      readonly id: string;
      readonly stored: true;
    };

/**
 * Fetch the writer projections (and bound metadata document projections when
 * needed) of listed folders in bounded batches of up to 32 via
 * `POST /containers/writer-projections/query`, falling back to
 * bounded-concurrency singular reads when a test mock omits the batch method.
 * Verification stays sequential and primes the metadata document projection
 * only after authenticating the container's signed role.
 */
export async function prefetchDestinationProjections(input: {
  containers: ReadonlyArray<DestinationPrefetchTarget>;
  includeMetadataDocument?: boolean | undefined;
  isCurrent?: (() => boolean) | undefined;
  runtime: RemoteContainerHydrationState["runtime"];
}): Promise<ReadonlyMap<string, PrefetchedDestinationProjection>> {
  const prefetched = new Map<string, PrefetchedDestinationProjection>();
  const includeMetadataDocument = input.includeMetadataDocument ?? true;
  if (
    input.containers.length === 0 ||
    input.isCurrent?.() === false ||
    (!includeMetadataDocument && input.containers.length <= 1)
  ) {
    return prefetched;
  }
  const queryBatch = input.runtime.apiClient.queryContainerWriterProjections;
  if (queryBatch) {
    try {
      const results = await queryBatch(
        input.containers.map((container) =>
          container.stored
            ? { id: container.id }
            : {
                id: container.id,
                listing: {
                  organizationId: container.organizationId,
                  parentId: container.parentId,
                },
              },
        ),
        {
          includeMetadataDocument,
          reportErrors: false,
          stillCurrent: input.isCurrent,
        },
      );
      for (const [id, item] of results) {
        if ("projection" in item) {
          prefetched.set(id, {
            isContainerCurrent: item.isContainerCurrent,
            isMetadataCurrent: item.isMetadataCurrent,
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
              container.stored
                ? undefined
                : {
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
