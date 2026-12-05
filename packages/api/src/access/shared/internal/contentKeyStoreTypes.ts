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

/**
 * What a caller's transaction already knows about the identifier's bundles;
 * at most one of these holds for a store.
 *
 * `created`: the genuine bundle just created for this identifier in this
 * transaction.
 *
 * `identifierInserted`: this transaction inserted the identifier's own row,
 * so it expects no epochs yet: whatever deletes an identifier deletes its
 * epochs with it, and only a transaction that can see the identifier writes
 * one. The store does not rely on that: `insertFirstEpochRow` inserts only
 * when there is none, and anything else takes the ordinary path.
 */
export type ContentKeyStoreCarriedState<TBundle> =
  | { readonly kind: "none" }
  | { readonly kind: "created"; readonly bundle: TBundle }
  | { readonly kind: "identifierInserted" };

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
    preparation: TPreparation,
  ) => Promise<TEpochRow | null>;
  /**
   * Inserts the epoch row only while the identifier has no epoch row at all,
   * in one statement; null when it has one. A store without it treats an
   * `identifierInserted` carried state as `none`.
   */
  readonly insertFirstEpochRow?:
    | ((
        input: TInput,
        executor: DatabaseSession,
        preparation: TPreparation,
      ) => Promise<TEpochRow | null>)
    | undefined;
  /**
   * Inserts the epoch's targets. `epochInserted` says the epoch row was
   * inserted by the same transaction: the insert may then resolve to the rows
   * it stored (its `RETURNING`), which are all of the epoch's targets. It
   * resolves to null when it does not return them, and should not return
   * rows the store would read back anyway.
   */
  readonly insertTargets: (
    epochId: string,
    targets: readonly TTarget[],
    executor: DatabaseSession,
    epochInserted: boolean,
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
  ) => TPreparation | Promise<TPreparation>;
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
