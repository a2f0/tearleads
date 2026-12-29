import type { TransparencyObjectTipState } from "@tearleads/api-shared/schema";
import {
  compareCanonicalStrings,
  type KeyingVerificationCode,
} from "@tearleads/crypto";
import {
  type CanonicalTransparencyLeaf,
  transparencyLeafCommitmentHash,
  transparencyLeafPrevHash,
} from "./leafTypes";

export type LineageValidationResult =
  | { readonly ok: true }
  | {
      readonly code: KeyingVerificationCode;
      readonly ok: false;
      readonly reason: string;
    };

type SlotTip = Extract<TransparencyObjectTipState, { readonly kind: "slot" }>;
type KeyedCounterTip = Extract<
  TransparencyObjectTipState,
  { readonly kind: "keyed_counter" }
>;
type AttachmentLeaf = Extract<
  CanonicalTransparencyLeaf,
  { readonly leafKind: "attachment_binding_event" }
>;

function refuse(
  code: KeyingVerificationCode,
  reason: string,
): LineageValidationResult {
  return { code, ok: false, reason };
}

function leafCounter(leaf: CanonicalTransparencyLeaf): {
  readonly counter: number;
  readonly exactStep: boolean;
  readonly field: string;
} | null {
  switch (leaf.leafKind) {
    case "user_device_state_head":
      return {
        counter: leaf.deviceStateVersion,
        exactStep: true,
        field: "deviceStateVersion",
      };
    case "principal_policy_head":
      return {
        counter: leaf.policyVersion,
        exactStep: true,
        field: "policyVersion",
      };
    case "access_manifest_head":
      return { counter: leaf.epoch, exactStep: true, field: "epoch" };
    case "document_content_key_bundle":
      return {
        counter: leaf.contentKeyEpoch,
        exactStep: true,
        field: "contentKeyEpoch",
      };
    case "document_content_head":
      return { counter: leaf.sequence, exactStep: false, field: "sequence" };
    default:
      return null;
  }
}

function leafKeyEpoch(
  leaf: CanonicalTransparencyLeaf,
): { readonly keyEpoch: number; readonly keyFingerprint: string } | null {
  switch (leaf.leafKind) {
    case "user_device_state_head":
      return {
        keyEpoch: leaf.keyEpoch,
        keyFingerprint: leaf.userEncryptionKeyFingerprint,
      };
    case "principal_policy_head":
      return { keyEpoch: leaf.keyEpoch, keyFingerprint: leaf.keyFingerprint };
    default:
      return null;
  }
}

function validateCounterAdvance(
  previous: number,
  leaf: CanonicalTransparencyLeaf,
): LineageValidationResult {
  const info = leafCounter(leaf);
  if (info === null) {
    return refuse(
      "equivocation",
      "transparency leaf kind is incompatible with prior objectKey lineage",
    );
  }
  if (info.counter <= previous) {
    return refuse(
      "rollback",
      `transparency leaf.${info.field} must advance past prior value`,
    );
  }
  if (info.exactStep && previous + 1 !== info.counter) {
    return refuse(
      "stale_predecessor",
      `transparency leaf.${info.field} must increment by 1`,
    );
  }
  return { ok: true };
}

function validateKeyEpochContinuity(input: {
  readonly nextEpoch: number;
  readonly nextFingerprint: string;
  readonly prevEpoch: number;
  readonly prevFingerprint: string;
  readonly seenKeyFingerprints: readonly string[];
}): LineageValidationResult {
  if (input.nextEpoch < input.prevEpoch) {
    return refuse(
      "key_epoch_reuse",
      "transparency leaf.keyEpoch cannot decrease",
    );
  }
  if (
    input.nextEpoch > input.prevEpoch &&
    input.prevEpoch + 1 !== input.nextEpoch
  ) {
    return refuse(
      "key_epoch_reuse",
      "transparency leaf.keyEpoch must advance by at most 1",
    );
  }
  if (
    input.nextEpoch === input.prevEpoch &&
    input.nextFingerprint !== input.prevFingerprint
  ) {
    return refuse(
      "key_epoch_reuse",
      "transparency leaf key fingerprint changed without advancing keyEpoch",
    );
  }
  if (
    input.nextEpoch > input.prevEpoch &&
    input.nextFingerprint === input.prevFingerprint
  ) {
    return refuse(
      "key_epoch_reuse",
      "transparency leaf.keyEpoch advanced without rotating key material",
    );
  }
  if (
    input.nextEpoch > input.prevEpoch &&
    input.seenKeyFingerprints.includes(input.nextFingerprint)
  ) {
    return refuse(
      "key_epoch_reuse",
      "transparency leaf key fingerprint was already used in an earlier keyEpoch",
    );
  }
  return { ok: true };
}

function validateFirstPostGenesisLeaf(
  leaf: CanonicalTransparencyLeaf,
): LineageValidationResult {
  const counterInfo = leafCounter(leaf);
  if (counterInfo !== null) {
    if (counterInfo.exactStep && counterInfo.counter !== 1) {
      return refuse(
        "stale_predecessor",
        `first post-genesis ${leaf.leafKind} leaf must start at 1 with null prevHash`,
      );
    }
    if (!counterInfo.exactStep && transparencyLeafPrevHash(leaf) !== null) {
      return refuse(
        "stale_predecessor",
        "first post-genesis document_content_head must have null prevHash",
      );
    }
    return { ok: true };
  }
  if (leaf.leafKind === "attachment_binding_event") {
    if (
      leaf.eventType !== "attachment.bind" ||
      leaf.prevHash !== null ||
      leaf.previousBindingId !== null
    ) {
      return refuse(
        "stale_predecessor",
        "first post-genesis attachment slot leaf must be an initial attachment.bind",
      );
    }
    return { ok: true };
  }
  if (leaf.leafKind === "purge_proof") {
    return refuse(
      "missing_dependency",
      "post-genesis purge_proof requires a prior logged access_manifest_head",
    );
  }
  return { ok: true };
}

function validateBoundSlotTransition(
  state: { readonly bindingId: string; readonly blobId: string },
  seenBindingIds: readonly string[],
  next: AttachmentLeaf,
): LineageValidationResult {
  if (next.eventType === "attachment.bind") {
    if (next.previousBindingId !== state.bindingId) {
      return refuse(
        "stale_predecessor",
        "replacement attachment.bind must cite the active bindingId in previousBindingId",
      );
    }
    if (seenBindingIds.includes(next.bindingId)) {
      return refuse(
        "equivocation",
        "attachment.bind must not reuse a prior bindingId in the same slot",
      );
    }
    return { ok: true };
  }
  if (next.bindingId !== state.bindingId) {
    return refuse(
      "object_mismatch",
      "attachment.detach bindingId must match the active slot bindingId",
    );
  }
  if (next.blobId !== state.blobId) {
    return refuse(
      "object_mismatch",
      "attachment.detach blobId must match the active slot blobId",
    );
  }
  return next.previousBindingId === null
    ? { ok: true }
    : refuse(
        "invalid_shape",
        "attachment.detach must set previousBindingId to null",
      );
}

function validateAttachmentSlotTransition(
  priorTip: SlotTip,
  next: AttachmentLeaf,
): LineageValidationResult {
  if (priorTip.state.status === "bound") {
    return validateBoundSlotTransition(
      priorTip.state,
      priorTip.seenBindingIds,
      next,
    );
  }
  if (next.eventType === "attachment.detach") {
    return refuse(
      "stale_predecessor",
      "attachment.detach cannot follow an already-detached slot",
    );
  }
  if (next.previousBindingId !== null) {
    return refuse(
      "invalid_shape",
      "post-detach attachment.bind must set previousBindingId to null",
    );
  }
  return priorTip.seenBindingIds.includes(next.bindingId)
    ? refuse(
        "equivocation",
        "post-detach attachment.bind must not reuse a prior bindingId in the same slot",
      )
    : { ok: true };
}

function validateKeyedCounterTransition(
  priorTip: KeyedCounterTip,
  leaf: CanonicalTransparencyLeaf,
): LineageValidationResult {
  const counterCheck = validateCounterAdvance(priorTip.counter, leaf);
  if (!counterCheck.ok) {
    return counterCheck;
  }
  const nextEpoch = leafKeyEpoch(leaf);
  if (nextEpoch === null) {
    return { ok: true };
  }
  return validateKeyEpochContinuity({
    nextEpoch: nextEpoch.keyEpoch,
    nextFingerprint: nextEpoch.keyFingerprint,
    prevEpoch: priorTip.keyEpoch,
    prevFingerprint: priorTip.keyFingerprint,
    seenKeyFingerprints: priorTip.seenKeyFingerprints,
  });
}

function validateSuccessorTransition(
  priorTip: TransparencyObjectTipState,
  leaf: CanonicalTransparencyLeaf,
): LineageValidationResult {
  if (
    priorTip.kind === "counter" &&
    priorTip.leafKind === "access_manifest_head" &&
    leaf.leafKind === "purge_proof"
  ) {
    return { ok: true };
  }
  if (priorTip.kind === "counter" && priorTip.leafKind === leaf.leafKind) {
    return validateCounterAdvance(priorTip.counter, leaf);
  }
  if (
    priorTip.kind === "keyed_counter" &&
    priorTip.leafKind === leaf.leafKind
  ) {
    return validateKeyedCounterTransition(priorTip, leaf);
  }
  if (
    priorTip.kind === "slot" &&
    leaf.leafKind === "attachment_binding_event"
  ) {
    return validateAttachmentSlotTransition(priorTip, leaf);
  }
  return refuse(
    "equivocation",
    "transparency leaf kind is incompatible with prior objectKey lineage",
  );
}

/**
 * Pure post-genesis lineage validation matching
 * `tearleads-core::transparency::lineage_transition::validate_post_genesis`
 * and document-purge sibling termination in `lineage.rs`.
 */
export function validatePostGenesisLineage(
  priorTip: TransparencyObjectTipState | undefined,
  leaf: CanonicalTransparencyLeaf,
  isDocumentPurged: boolean,
): LineageValidationResult {
  if (isDocumentPurged) {
    return refuse(
      "unauthorized",
      "transparency leaf targets a document already terminated by purge_proof",
    );
  }
  if (priorTip === undefined) {
    return validateFirstPostGenesisLeaf(leaf);
  }
  if (priorTip.kind === "terminal") {
    return refuse(
      "unauthorized",
      "transparency leaf cannot follow a terminal or immutable objectKey entry",
    );
  }
  if (transparencyLeafPrevHash(leaf) !== priorTip.commitmentHash) {
    return refuse(
      "stale_predecessor",
      "transparency leaf.prevHash does not match prior logged commitment hash",
    );
  }
  return validateSuccessorTransition(priorTip, leaf);
}

function addSortedUnique(
  existing: readonly string[],
  values: readonly string[],
): string[] {
  const set = new Set(existing);
  for (const value of values) {
    set.add(value);
  }
  return [...set].sort(compareCanonicalStrings);
}

function advanceSlotTip(
  priorTip: TransparencyObjectTipState | undefined,
  leaf: AttachmentLeaf,
  commitmentHash: string,
): SlotTip {
  const existingSeen = priorTip?.kind === "slot" ? priorTip.seenBindingIds : [];
  const additions =
    leaf.previousBindingId === null
      ? [leaf.bindingId]
      : [leaf.previousBindingId, leaf.bindingId];
  return {
    commitmentHash,
    kind: "slot",
    seenBindingIds: addSortedUnique(existingSeen, additions),
    state:
      leaf.eventType === "attachment.bind"
        ? { bindingId: leaf.bindingId, blobId: leaf.blobId, status: "bound" }
        : { detachedBindingId: leaf.bindingId, status: "detached" },
  };
}

function advanceKeyedCounterTip(
  priorTip: TransparencyObjectTipState | undefined,
  leaf: Extract<
    CanonicalTransparencyLeaf,
    { readonly leafKind: "principal_policy_head" | "user_device_state_head" }
  >,
  commitmentHash: string,
): KeyedCounterTip {
  const existingSeen =
    priorTip?.kind === "keyed_counter" ? priorTip.seenKeyFingerprints : [];
  const counter =
    leaf.leafKind === "user_device_state_head"
      ? leaf.deviceStateVersion
      : leaf.policyVersion;
  const keyFingerprint =
    leaf.leafKind === "user_device_state_head"
      ? leaf.userEncryptionKeyFingerprint
      : leaf.keyFingerprint;
  return {
    commitmentHash,
    counter,
    keyEpoch: leaf.keyEpoch,
    keyFingerprint,
    kind: "keyed_counter",
    leafKind: leaf.leafKind,
    seenKeyFingerprints: addSortedUnique(existingSeen, [keyFingerprint]),
  };
}

/**
 * Pure total tip transition matching
 * `tearleads-core::transparency::lineage_transition::advance_tip`.
 */
export function advanceObjectLineageTip(
  priorTip: TransparencyObjectTipState | undefined,
  leaf: CanonicalTransparencyLeaf,
): TransparencyObjectTipState {
  const commitmentHash = transparencyLeafCommitmentHash(leaf);
  switch (leaf.leafKind) {
    case "user_device_state_head":
    case "principal_policy_head":
      return advanceKeyedCounterTip(priorTip, leaf, commitmentHash);
    case "access_manifest_head":
      return {
        commitmentHash,
        counter: leaf.epoch,
        kind: "counter",
        leafKind: leaf.leafKind,
      };
    case "document_content_key_bundle":
      return {
        commitmentHash,
        counter: leaf.contentKeyEpoch,
        kind: "counter",
        leafKind: leaf.leafKind,
      };
    case "document_content_head":
      return {
        commitmentHash,
        counter: leaf.sequence,
        kind: "counter",
        leafKind: leaf.leafKind,
      };
    case "attachment_binding_event":
      return advanceSlotTip(priorTip, leaf, commitmentHash);
    case "root_identity_pop":
    case "purge_proof":
      return {
        commitmentHash,
        kind: "terminal",
        leafKind: leaf.leafKind,
      };
  }
}
