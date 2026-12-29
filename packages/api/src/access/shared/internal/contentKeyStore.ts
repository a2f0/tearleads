import type {
  ApiDatabase,
  DatabaseSession,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { KeyingVerificationError, type WriteHeader } from "@tearleads/crypto";
import type { AnyColumn } from "drizzle-orm";
import { canonicalJsonEquals } from "../../../utils/canonicalJson";
import type {
  ContentKeyBundle,
  ContentKeyEpochRow,
  ContentKeyStoreCarriedState,
  ContentKeyStoreInput,
  CreateContentKeyStoreOptions,
} from "./contentKeyStoreTypes";
import { targetEnvelopeBundlesEqual } from "./targetEnvelopeBundles";

type StoredContentKeyBundleWithMeta<TBundle, TCurrentTargets> = TBundle & {
  readonly currentTargets: TCurrentTargets;
  readonly epochCreated: boolean;
};

class ContentKeyStore<
  TTarget,
  TInput extends ContentKeyStoreInput<TTarget>,
  TEpochRow extends ContentKeyEpochRow,
  TBundle extends ContentKeyBundle<TTarget>,
  TCurrentTargets,
  TPreparation,
> {
  constructor(
    private readonly options: CreateContentKeyStoreOptions<
      TTarget,
      TInput,
      TEpochRow,
      TBundle,
      TCurrentTargets,
      TPreparation
    >,
  ) {}

  async getBundle(
    identifier: string,
    contentKeyEpoch: number,
    executor: DatabaseSession,
  ): Promise<TBundle | null> {
    const row = await this.options.loadEpochRow(
      identifier,
      contentKeyEpoch,
      executor,
    );
    return row ? this.options.toStoredBundle(row, executor) : null;
  }

  async getLatestBundle(
    identifier: string,
    executor: DatabaseSession,
  ): Promise<TBundle | null> {
    const row = await this.options.loadLatestEpochRow(identifier, executor);
    return row ? this.options.toStoredBundle(row, executor) : null;
  }

  async getLatestContentKeyEpoch(
    identifier: string,
    executor: DatabaseSession,
  ): Promise<number | null> {
    const row = await this.options.loadLatestEpochRow(identifier, executor);
    return row?.contentKeyEpoch ?? null;
  }

  /**
   * The submitted epoch's bundle and the latest one. Epochs are unique per
   * identifier, so when the submitted epoch is the latest both are the same
   * row, and an epoch above the latest has no row; each row loads once.
   */
  private async loadStoreBundles(
    identifier: string,
    contentKeyEpoch: number,
    executor: DatabaseSession,
    carried: ContentKeyStoreCarriedState<TBundle>,
  ): Promise<{
    readonly existingBundle: TBundle | null;
    readonly latestBundle: TBundle | null;
  }> {
    // A caller may carry the genuine bundle just created for this identifier
    // in this transaction. All validation and reconciliation still run below.
    if (
      carried.kind === "created" &&
      carried.bundle.contentKeyEpoch === contentKeyEpoch
    ) {
      return { existingBundle: carried.bundle, latestBundle: carried.bundle };
    }
    const latestRow = await this.options.loadLatestEpochRow(
      identifier,
      executor,
    );
    if (!latestRow) return { existingBundle: null, latestBundle: null };
    const latestBundle = await this.options.toStoredBundle(latestRow, executor);
    if (latestRow.contentKeyEpoch === contentKeyEpoch)
      return { existingBundle: latestBundle, latestBundle };
    if (latestRow.contentKeyEpoch < contentKeyEpoch)
      return { existingBundle: null, latestBundle };
    return {
      existingBundle: await this.getBundle(
        identifier,
        contentKeyEpoch,
        executor,
      ),
      latestBundle,
    };
  }

  private async createBundle(
    input: TInput,
    executor: DatabaseSession,
    preparation: TPreparation,
  ): Promise<{ readonly bundle: TBundle; readonly epochCreated: boolean }> {
    const identifier = this.options.getIdentifier(input);
    const insertedEpochRow = await this.options.insertEpochRow(
      input,
      executor,
      preparation,
    );
    const epochRow =
      insertedEpochRow ??
      (await this.options.loadEpochRow(
        identifier,
        input.contentKeyEpoch,
        executor,
      ));
    if (!epochRow) {
      throw this.options.createMissingEpochError();
    }
    const epochCreated = insertedEpochRow !== null;
    const bundle = await this.storeBundleTargets(
      input,
      executor,
      epochRow,
      epochCreated,
    );
    return { bundle, epochCreated };
  }

  /**
   * Insert the targets and compare the stored bundle with the submission. An
   * epoch row this transaction inserted cannot have had targets, so the rows
   * its target insert returned are the stored ones; any other epoch may hold
   * targets already, and is read back.
   */
  private async storeBundleTargets(
    input: TInput,
    executor: DatabaseSession,
    epochRow: TEpochRow,
    epochInserted: boolean,
  ): Promise<TBundle> {
    const insertedTargets = await this.options.insertTargets(
      epochRow.id,
      input.targets,
      executor,
      epochInserted,
    );
    const storedBundle = await this.options.toStoredBundle(
      epochRow,
      executor,
      epochInserted ? (insertedTargets ?? undefined) : undefined,
    );
    if (
      !targetEnvelopeBundlesEqual(
        storedBundle.targets,
        input.targets,
        this.options.sortTargetEnvelopes,
        this.options.targetEnvelopeEqual,
      )
    )
      throw this.options.createBundleConflictError();

    return storedBundle;
  }

  // First bundle of an identifier this transaction inserted (`identifierInserted`):
  // planned against nothing stored; non-1 epochs fall through to loadStoreBundles.
  private async createFirstBundle(
    input: TInput,
    executor: DatabaseSession,
    currentTargets: TCurrentTargets,
  ): Promise<TBundle | null> {
    const { insertFirstEpochRow } = this.options;
    if (!insertFirstEpochRow) return null;
    const preparation = await this.options.prepareStore({
      currentTargets,
      input,
      latestBundle: null,
    });
    const epochRow = await insertFirstEpochRow(input, executor, preparation);
    return epochRow
      ? this.storeBundleTargets(input, executor, epochRow, true)
      : null;
  }

  async storeInTransaction(
    input: TInput,
    executor: DatabaseTransaction,
    carried: ContentKeyStoreCarriedState<TBundle> = { kind: "none" },
  ): Promise<StoredContentKeyBundleWithMeta<TBundle, TCurrentTargets>> {
    const identifier = this.options.getIdentifier(input);
    const currentTargets = await this.options.validateCurrentTargets(
      input,
      executor,
    );
    if (carried.kind === "identifierInserted" && input.contentKeyEpoch === 1) {
      const firstBundle = await this.createFirstBundle(
        input,
        executor,
        currentTargets,
      );
      if (firstBundle) {
        return { ...firstBundle, currentTargets, epochCreated: true };
      }
    }
    const { existingBundle, latestBundle } = await this.loadStoreBundles(
      identifier,
      input.contentKeyEpoch,
      executor,
      carried,
    );
    const preparation = await this.options.prepareStore({
      currentTargets,
      input,
      latestBundle,
    });
    if (!existingBundle) {
      const created = await this.createBundle(input, executor, preparation);
      return {
        ...created.bundle,
        currentTargets,
        epochCreated: created.epochCreated,
      };
    }
    const bundle = targetEnvelopeBundlesEqual(
      existingBundle.targets,
      input.targets,
      this.options.sortTargetEnvelopes,
      this.options.targetEnvelopeEqual,
    )
      ? await this.options.refreshExistingBundleMetadata({
          existingBundle,
          nextBundle: input,
          executor,
        })
      : await this.options.reconcileExistingBundle({
          currentTargets,
          existingBundle,
          executor,
          input,
          latestBundle,
          preparation,
        });
    return { ...bundle, currentTargets, epochCreated: false };
  }

  store(
    input: TInput,
    database: ApiDatabase,
  ): Promise<StoredContentKeyBundleWithMeta<TBundle, TCurrentTargets>> {
    return database.transaction((tx) => this.storeInTransaction(input, tx));
  }
}

export function createContentKeyStore<
  TTarget,
  TInput extends ContentKeyStoreInput<TTarget>,
  TEpochRow extends ContentKeyEpochRow,
  TBundle extends ContentKeyBundle<TTarget>,
  TCurrentTargets,
  TPreparation,
>(
  options: CreateContentKeyStoreOptions<
    TTarget,
    TInput,
    TEpochRow,
    TBundle,
    TCurrentTargets,
    TPreparation
  >,
) {
  return new ContentKeyStore(options);
}

export function carryForwardContentKeyTargets<
  TCurrentTarget,
  TEnvelope,
>(input: {
  readonly currentTargets: readonly TCurrentTarget[];
  readonly previousTargets: readonly TEnvelope[];
  readonly requireSameTargetCount?: boolean | undefined;
  readonly sortTargetEnvelopes: (targets: readonly TEnvelope[]) => TEnvelope[];
  readonly targetKey: (target: TCurrentTarget | TEnvelope) => string;
  readonly targetKeyMaterialEqual: (
    previous: TEnvelope,
    current: TCurrentTarget,
  ) => boolean;
  readonly toEnvelope: (
    current: TCurrentTarget,
    previous: TEnvelope,
  ) => TEnvelope;
}): TEnvelope[] | null {
  const previousByTargetKey = new Map(
    input.previousTargets.map((target) => [input.targetKey(target), target]),
  );
  if (
    input.requireSameTargetCount &&
    previousByTargetKey.size !== input.currentTargets.length
  ) {
    return null;
  }

  const targets: TEnvelope[] = [];
  for (const currentTarget of input.currentTargets) {
    const previousTarget = previousByTargetKey.get(
      input.targetKey(currentTarget),
    );
    if (
      !previousTarget ||
      !input.targetKeyMaterialEqual(previousTarget, currentTarget)
    ) {
      return null;
    }
    targets.push(input.toEnvelope(currentTarget, previousTarget));
  }

  return input.sortTargetEnvelopes(targets);
}

export async function projectLatestContentKeyBundle<TBundle>(input: {
  readonly assertTargetsCurrent: (bundle: TBundle) => void;
  readonly getLatestBundle: () => Promise<TBundle | null>;
  readonly metadataIsCurrent: (bundle: TBundle) => boolean;
  readonly refreshForCurrentTargets: (bundle: TBundle) => TBundle | null;
}): Promise<{ readonly bundle: TBundle; readonly stale: boolean } | null> {
  const bundle = await input.getLatestBundle();
  if (!bundle) {
    return null;
  }

  if (!input.metadataIsCurrent(bundle)) {
    const refreshedBundle = input.refreshForCurrentTargets(bundle);
    if (!refreshedBundle) {
      return { bundle, stale: true };
    }
    input.assertTargetsCurrent(refreshedBundle);
    return { bundle: refreshedBundle, stale: false };
  }

  input.assertTargetsCurrent(bundle);
  return { bundle, stale: false };
}

export function currentTargetsCanCarryPreviousBundle<
  TCurrentTarget,
  TEnvelope,
>(input: {
  readonly currentTargets: readonly TCurrentTarget[];
  readonly previousTargets: readonly TEnvelope[];
  readonly targetKey: (target: TCurrentTarget | TEnvelope) => string;
  readonly targetKeyMaterialEqual: (
    previous: TEnvelope,
    current: TCurrentTarget,
  ) => boolean;
}): boolean {
  const currentByTargetKey = new Map(
    input.currentTargets.map((target) => [input.targetKey(target), target]),
  );
  return input.previousTargets.every((previousTarget) => {
    const currentTarget = currentByTargetKey.get(
      input.targetKey(previousTarget),
    );
    return (
      currentTarget !== undefined &&
      input.targetKeyMaterialEqual(previousTarget, currentTarget)
    );
  });
}

interface ContentWriteHeaderInput {
  readonly header: WriteHeader;
  readonly headerHash: string;
}

/** The signed write header as the store holds it. */
export interface StoredContentWriteHeader {
  readonly header: WriteHeader;
  readonly headerHash: string;
}

/** The columns a write-header insert returns and a retry reads back. */
export function writeHeaderColumns<
  TTable extends { readonly header: AnyColumn; readonly headerHash: AnyColumn },
>(table: TTable): Pick<TTable, "header" | "headerHash"> {
  return { header: table.header, headerHash: table.headerHash };
}

interface ContentWriteHeaderRow extends StoredContentWriteHeader {
  readonly recordId: string;
}

interface CreateContentWriteHeaderStoreOptions<
  TInput extends ContentWriteHeaderInput,
  TRow extends ContentWriteHeaderRow,
> {
  readonly createConflictError: () => Error;
  readonly createObjectMismatchError: () => Error;
  readonly ensureContentKeyEpoch?:
    | ((contentKeyEpoch: number) => void)
    | undefined;
  readonly expectedObjectKind: WriteHeader["objectKind"];
  readonly getObjectId: (input: TInput) => string;
  readonly getRecordId: (input: TInput) => string;
  /** The stored header from the insert's `RETURNING` (null on conflict). */
  readonly insert: (
    input: TInput,
    executor: DatabaseSession,
  ) => Promise<StoredContentWriteHeader | null>;
  readonly list: (
    recordIds: readonly string[],
    executor: DatabaseSession,
  ) => Promise<readonly TRow[]>;
  readonly loadStoredHeader: (
    recordId: string,
    executor: DatabaseSession,
  ) => Promise<StoredContentWriteHeader | null>;
}

/**
 * Other devices verify the stored header's signature while the writer keeps
 * its own signed copy, so a store that normalizes it (a dropped millisecond)
 * must fail the writing transaction, on a fresh insert and on a retry.
 */
export function assertStoredWriteHeaderVerbatim(
  stored: StoredContentWriteHeader,
  input: ContentWriteHeaderInput,
): void {
  if (
    stored.headerHash !== input.headerHash ||
    !canonicalJsonEquals(stored.header, input.header)
  ) {
    throw new KeyingVerificationError(
      "invalid_shape",
      "Stored write header does not preserve the signed header verbatim",
    );
  }
}

export function createContentWriteHeaderStore<
  TInput extends ContentWriteHeaderInput,
  TRow extends ContentWriteHeaderRow = ContentWriteHeaderRow,
>(options: CreateContentWriteHeaderStoreOptions<TInput, TRow>) {
  return {
    list: async (
      recordIds: readonly string[],
      executor: DatabaseSession,
    ): Promise<Map<string, Omit<TRow, "recordId">>> => {
      const uniqueRecordIds = [...new Set(recordIds)];
      if (uniqueRecordIds.length === 0) {
        return new Map();
      }

      const rows = await options.list(uniqueRecordIds, executor);
      return new Map(
        rows.map((row) => {
          const { recordId, ...stored } = row;
          return [recordId, stored];
        }),
      );
    },
    store: async (input: TInput, executor: DatabaseSession): Promise<void> => {
      if (
        input.header.objectKind !== options.expectedObjectKind ||
        input.header.objectId !== options.getObjectId(input)
      ) {
        throw options.createObjectMismatchError();
      }
      options.ensureContentKeyEpoch?.(input.header.contentKeyEpoch);

      const inserted = await options.insert(input, executor);
      if (inserted) {
        assertStoredWriteHeaderVerbatim(inserted, input);
        return;
      }

      const existing = await options.loadStoredHeader(
        options.getRecordId(input),
        executor,
      );
      if (existing?.headerHash !== input.headerHash) {
        throw options.createConflictError();
      }
      assertStoredWriteHeaderVerbatim(existing, input);
    },
  };
}
