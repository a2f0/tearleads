import { listArtifactBound } from "../access/accessWire";
import { type ArtifactJson, encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import type {
  BlobContentKeyTarget,
  DocumentContentKeyTarget,
} from "./containerKekTypes";
import {
  answerList,
  answerOf,
  answerRecord,
  answerText,
} from "./containerKekWire";

/*
 * How content-key targets cross into and out of `@tearleads/core`, whose
 * `ContainerKeyingService` derives and hashes them. Nothing here judges
 * one: what is read of an answer is held to its type, and an answer that is
 * not what the core says it answers with is a fault.
 */

/**
 * `value` as an artifact named `label` where it is refused as too long. No
 * `@tearleads/validators` limit caps the lists these artifacts hold, so one
 * is as long as a keying request carries.
 */
export function targetArtifact(value: unknown, label: string): ArtifactJson {
  return encodeArtifactJson(value, listArtifactBound(label));
}

function fault(): never {
  throw new Error("@tearleads/core answered with a target that is none");
}

/**
 * A document content-key target the core derived: its container, that
 * container's manifest hash, its key epoch's id, and that epoch's number,
 * in that order. `length` is how many values the target's list holds.
 */
function containerTargetFromAnswer(
  target: readonly unknown[],
  length: number,
): DocumentContentKeyTarget {
  const [containerId, containerManifestHash, containerKeyEpochId, epoch] =
    target;
  if (target.length !== length || typeof epoch !== "number") return fault();
  return {
    containerId: answerText(containerId),
    containerManifestHash: answerText(containerManifestHash),
    containerKeyEpochId: answerText(containerKeyEpochId),
    containerKeyEpoch: epoch,
  };
}

export function documentTargetFromAnswer(
  value: unknown,
): DocumentContentKeyTarget {
  return containerTargetFromAnswer(answerList(value), 4);
}

/** A blob content-key target: a document's, then its binding and document. */
export function blobTargetFromAnswer(value: unknown): BlobContentKeyTarget {
  const target = answerList(value);
  const [, , , , bindingId, documentId] = target;
  return {
    ...containerTargetFromAnswer(target, 6),
    bindingId: answerText(bindingId),
    documentId: answerText(documentId),
  };
}

/** A list of texts the core answered with. */
export function answerTexts(value: unknown): string[] {
  return answerList(value).map(answerText);
}

/** What the core derives from `evidence`, for a document or a blob. */
export function deriveContentKeyTargets(
  kind: "blob" | "document",
  evidence: unknown,
): Readonly<Record<string, unknown>> {
  const { outcome } = containerKeyingClient.deriveContentKeyKekTargets({
    evidence: {
      case: kind,
      value: targetArtifact(evidence, `${kind} KEK target derivation`),
    },
  });
  return answerRecord(answerOf(outcome));
}

/** The hash a document's or a blob's content-key targets are named by. */
export function contentKeyTargetHash(
  kind: "blob",
  targets: readonly BlobContentKeyTarget[],
): string;
export function contentKeyTargetHash(
  kind: "document",
  targets: readonly DocumentContentKeyTarget[],
): string;
export function contentKeyTargetHash(
  kind: "blob" | "document",
  targets: readonly DocumentContentKeyTarget[],
): string {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: {
      case: `${kind}ContentKeyTargets`,
      value: targetArtifact(targets, `${kind} content-key targets`),
    },
  });
  return digestHex(outcome);
}
