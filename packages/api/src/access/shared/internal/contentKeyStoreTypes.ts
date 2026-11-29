import type { DatabaseSession } from "@tearleads/api-shared/postgres";

export interface ContentKeyBundle<TTarget> {
  readonly contentKeyEpoch: number;
  readonly targetHash: string;
  readonly targets: readonly TTarget[];
}

export interface ContentKeyStoreInput<TTarget> {
  readonly contentKeyEpoch: number;
  readonly targetHash: string;
  readonly targets: readonly TTarget[];
}

interface StorePreparationInput<TInput, TBundle, TCurrentTargets> {
  readonly currentTargets: TCurrentTargets;
  readonly input: TInput;
  readonly latestBundle: TBundle | null;
}

interface ReconcileBundleInput<TInput, TBundle, TCurrentTargets, TPreparation>
  extends StorePreparationInput<TInput, TBundle, TCurrentTargets> {
  readonly existingBundle: TBundle;
  readonly executor: DatabaseSession;
  readonly preparation: TPreparation;
}

export interface ContentKeyEpochRow {
  readonly contentKeyEpoch: number;
  readonly id: string;
}

/** What a caller's transaction already knows about the identifier's bundles. */
export interface ContentKeyStoreCarriedState<TBundle, TEpochRow> {
  /** The genuine bundle just created for this identifier in this transaction. */
  readonly createdBundle?: TBundle | undefined;
  /**
   * This transaction inserted the identifier's own row, so it has no epochs
   * yet: whatever deletes an identifier deletes its epochs with it, and only
   * a transaction that can see the identifier writes one.
   */
  readonly identifierInserted?: boolean | undefined;
  /**
   * The identifier's latest epoch row as this transaction read it under a
   * lock every writer of the identifier's epochs needs, with no epoch write
   * of its own since; null when it has none.
   */
  readonly latestEpochRow?: (() => Promise<TEpochRow | null>) | undefined;
}

export interface CreateContentKeyStoreOptions<
  TTarget,
  TInput extends ContentKeyStoreInput<TTarget>,
  TEpochRow extends ContentKeyEpochRow,
  TBundle extends ContentKeyBundle<TTarget>,
  TCurrentTargets,
  TPreparation,
> {
  readonly createBundleConflictError: () => Error;
  readonly createMissingEpochError: () => Error;
  readonly getIdentifier: (input: TInput) => string;
  readonly insertEpochRow: (
    input: TInput,
    executor: DatabaseSession,
  ) => Promise<TEpochRow | null>;
  /**
   * Inserts the epoch's targets. May resolve to the rows the insert stored
   * (its `RETURNING`), which are all of the epoch's targets when the epoch
   * row was inserted by the same transaction; null when it does not return
   * them.
   */
  readonly insertTargets: (
    epochId: string,
    targets: readonly TTarget[],
    executor: DatabaseSession,
  ) => Promise<readonly TTarget[] | null>;
  readonly loadEpochRow: (
    identifier: string,
    contentKeyEpoch: number,
    executor: DatabaseSession,
  ) => Promise<TEpochRow | null>;
  readonly loadLatestEpochRow: (
    identifier: string,
    executor: DatabaseSession,
  ) => Promise<TEpochRow | null>;
  readonly prepareStore: (
    input: StorePreparationInput<TInput, TBundle, TCurrentTargets>,
  ) => TPreparation;
  readonly reconcileExistingBundle: (
    input: ReconcileBundleInput<TInput, TBundle, TCurrentTargets, TPreparation>,
  ) => Promise<TBundle>;
  readonly refreshExistingBundleMetadata: (input: {
    readonly existingBundle: TBundle;
    readonly executor: DatabaseSession;
    readonly nextBundle: TInput;
  }) => Promise<TBundle>;
  readonly sortTargetEnvelopes: (
    targets: readonly TTarget[],
  ) => readonly TTarget[];
  readonly targetEnvelopeEqual: (left: TTarget, right: TTarget) => boolean;
  /** `storedTargets` are the epoch's targets when the caller already has them. */
  readonly toStoredBundle: (
    row: TEpochRow,
    executor: DatabaseSession,
    storedTargets?: readonly TTarget[],
  ) => Promise<TBundle>;
  readonly validateCurrentTargets: (
    input: TInput,
    executor: DatabaseSession,
  ) => Promise<TCurrentTargets>;
}
