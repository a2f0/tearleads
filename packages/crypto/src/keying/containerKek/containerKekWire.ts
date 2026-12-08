import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { crossingLength, listArtifactBound } from "../access/accessWire";
import {
  type ArtifactJson,
  encodeArtifactJson,
  type KeyingArtifactBound,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { type KeyingOutcome, recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { normalizeKekRecipientKind } from "../core/shared";
import type {
  ContainerKekRecipientTarget,
  ContainerKeyEpoch,
  ContainerKeyWrap,
} from "./containerKekTypes";

/*
 * How the container KEK verifiers' arguments and answers cross into and out
 * of `@tearleads/core`, whose `ContainerKeyingService` normalizes, hashes,
 * and verifies them. Nothing here judges an artifact.
 *
 * An answer is canonical JSON the core wrote, and what is read of it here is
 * held to its type: an answer that is not what the core says it answers with
 * is a fault, thrown as a plain error and never read as acceptance.
 */

/** The bound of a list no `@tearleads/validators` limit caps. */
const KEK_BOUND: KeyingArtifactBound = listArtifactBound("container KEK state");

/**
 * The most text the artifacts of one container KEK request hold together,
 * in UTF-16 code units: two artifacts at their bound, as the core holds a
 * request to.
 */
const MAX_REQUEST_LENGTH = 2 * MAX_KEYING_ARTIFACT_JSON_LENGTH;

const KEY_EPOCH_BOUND: KeyingArtifactBound = recordArtifactBound(
  "container key epoch",
);

/** `value` as an artifact of a container KEK request. */
export function kekArtifact(value: unknown): ArtifactJson {
  return encodeArtifactJson(value, KEK_BOUND);
}

/**
 * The longest public key that crosses as text beside the evidence, in
 * UTF-16 code units: an ML-KEM-1024 key is 2,092 of base64. A longer text
 * is no such key, and crosses in the evidence to be refused as one.
 */
export const MAX_PUBLIC_KEY_TEXT_LENGTH = 4096;

/** Whether artifacts and optional text beside them fit in one request. */
export function requestFits(
  artifacts: readonly ArtifactJson[],
  besideLength = 0,
): boolean {
  let length = besideLength;
  for (const artifact of artifacts) length += crossingLength(artifact);
  return length <= MAX_REQUEST_LENGTH;
}

/**
 * Refuses artifacts that are together more than one request carries.
 * `besideLength` is what crosses beside them as text.
 */
export function assertRequestCrosses(
  artifacts: readonly ArtifactJson[],
  besideLength = 0,
): void {
  if (!requestFits(artifacts, besideLength)) KEK_BOUND.refuseOversize();
}

/** What stands in a wrap for text the core holds and does not read. */
const HELD_TEXT = "-";
const HELD_KEYS = ["kemCipherText", "wrappedKey"] as const;

/** A value as it was read to cross, and whether that made a copy of it. */
interface ReadOnce {
  readonly value: unknown;
  readonly copied: boolean;
}

/**
 * `value` as it was read here, once: a copy of an object whose own
 * properties are all enumerable and named by strings, which is what a served
 * artifact is. Any other value is returned as it is, and the core refuses it
 * where it must be such an object.
 *
 * The core judges the text written from this copy, so what it accepts is
 * the copy: a value built from the copy holds exactly what the core read.
 */
export function readOnce(value: unknown): ReadOnce {
  return isPlainObject(value) &&
    Reflect.ownKeys(value).length === Object.keys(value).length
    ? { value: { ...value }, copied: true }
    : { value, copied: false };
}

/** A key epoch as it crosses, and as it was read for that. */
export interface CrossedKeyEpoch {
  readonly keyEpoch: ArtifactJson;
  readonly read: unknown;
}

/** `keyEpoch` as an artifact: one record of scalar fields. */
export function keyEpochArtifact(keyEpoch: unknown): ArtifactJson {
  return encodeArtifactJson(keyEpoch, KEY_EPOCH_BOUND);
}

export function crossKeyEpoch(keyEpoch: unknown): CrossedKeyEpoch {
  const { value: read } = readOnce(keyEpoch);
  return { keyEpoch: keyEpochArtifact(read), read };
}

/** Wraps as they cross, and each as it was read for that. */
export interface CrossedWraps {
  /** The list the core reads, a stand-in in place of each text it holds. */
  readonly wraps: unknown;
  /** Each wrap as it was read, with the text it was handed. */
  readonly read: readonly unknown[];
}

/** Text that is not empty crosses as a stand-in; any other value as it is. */
function standIn(text: unknown): unknown {
  return typeof text === "string" && text.length > 0 ? HELD_TEXT : text;
}

/**
 * `wraps` as the core reads them. A wrap's ML-KEM ciphertext is 2 KiB of
 * base64 that the verifier holds only to be text that is not empty, so it
 * and the wrapped key cross as a stand-in that is.
 */
export function crossWraps(wraps: unknown): CrossedWraps {
  if (!Array.isArray(wraps)) return { wraps, read: [] };
  // Each item is taken from the list once, and read once.
  const read = Array.from(wraps, readOnce);
  const crossed = read.map(({ copied, value }) => {
    // Only a wrap that was copied is rewritten: any other value crosses as
    // the caller handed it, with whatever a copy would have dropped.
    if (!copied || !isPlainObject(value)) return value;
    // A wrap keeps the properties it has: one that lacks either gains none.
    const lean = { ...value };
    for (const key of HELD_KEYS) {
      if (Object.hasOwn(lean, key)) lean[key] = standIn(lean[key]);
    }
    return lean;
  });
  return { wraps: crossed, read: read.map(({ value }) => value) };
}

function fault(what: string): never {
  throw new Error(`@tearleads/core answered ${what}`);
}

/** The value of a keying answer as the object its canonical JSON spells. */
export function answerOf(outcome: KeyingOutcome<string>): unknown {
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  const answer: unknown = JSON.parse(outcome.value);
  return answer;
}

export function answerRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : fault("with a value that is no object");
}

export function answerList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : fault("with a value that is no list");
}

export function answerText(value: unknown): string {
  return typeof value === "string"
    ? value
    : fault("with a value that is no text");
}

/** A field of an artifact the core accepted with text there. */
export function acceptedText(value: unknown): string {
  return typeof value === "string"
    ? value
    : fault("for an artifact it was not handed");
}

/**
 * The key epoch the core accepted, as it normalizes one: the fields of the
 * epoch as it was read to cross, which are the values the core read.
 */
export function keyEpochAsAccepted({
  read,
}: CrossedKeyEpoch): ContainerKeyEpoch {
  const {
    accessManifestHash,
    containerId,
    createdByEventHash,
    createdByManifestHash,
    id,
    keyEpoch,
    parentContainerKeyEpochId,
  } = answerRecord(read);
  if (typeof keyEpoch !== "number") {
    return fault("for an artifact it was not handed");
  }
  return {
    id: acceptedText(id),
    containerId: acceptedText(containerId),
    keyEpoch,
    accessManifestHash: acceptedText(accessManifestHash),
    parentContainerKeyEpochId:
      parentContainerKeyEpochId === null
        ? null
        : acceptedText(parentContainerKeyEpochId),
    createdByEventHash: acceptedText(createdByEventHash),
    createdByManifestHash: acceptedText(createdByManifestHash),
  };
}

/**
 * A recipient target the core derived: its kind, its recipient, the
 * recipient's key epoch, and the fingerprint, in that order.
 */
export function targetFromAnswer(value: unknown): ContainerKekRecipientTarget {
  const target = answerList(value);
  if (target.length !== 4) return fault("with a target that is none");
  const [recipientKind, recipientId, recipientKeyEpochId, fingerprint] = target;
  return {
    recipientKind: normalizeKekRecipientKind(
      recipientKind,
      "container KEK recipient target",
    ),
    recipientId: answerText(recipientId),
    recipientKeyEpochId: answerText(recipientKeyEpochId),
    recipientKeyFingerprint: answerText(fingerprint),
  };
}

/**
 * A wrap the core accepted, as it normalizes one: the wrap as it was read
 * to cross, which holds the values the core read, and the ciphertext and
 * wrapped key the core held to be text.
 */
function wrapAsAccepted(read: unknown): ContainerKeyWrap {
  const {
    containerKeyEpochId,
    kemCipherText,
    recipientId,
    recipientKeyEpochId,
    recipientKeyFingerprint,
    recipientKind,
    wrapManifestHash,
    wrappedKey,
  } = answerRecord(read);
  return {
    containerKeyEpochId: acceptedText(containerKeyEpochId),
    recipientKind: normalizeKekRecipientKind(
      recipientKind,
      "container key wrap",
    ),
    recipientId: acceptedText(recipientId),
    recipientKeyEpochId: acceptedText(recipientKeyEpochId),
    recipientKeyFingerprint: acceptedText(recipientKeyFingerprint),
    kemCipherText: acceptedText(kemCipherText),
    wrappedKey: acceptedText(wrappedKey),
    wrapManifestHash: acceptedText(wrapManifestHash),
  };
}

/**
 * The wraps the core accepted, in the canonical order it put them in. The
 * core answers with where each wrap was in the list it read, and accepts a
 * list only whole: an order that is not every wrap of the list, once each,
 * is a fault.
 */
export function wrapsAsAccepted(
  order: unknown,
  { read }: CrossedWraps,
): ContainerKeyWrap[] {
  const indexes = answerList(order);
  if (indexes.length !== read.length || new Set(indexes).size !== read.length) {
    return fault("with wraps that are not the ones it was handed");
  }
  return indexes.map((index) =>
    wrapAsAccepted(typeof index === "number" ? read[index] : undefined),
  );
}
