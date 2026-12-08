import type { ContainerKeyingServiceClient } from "@tearleads/core";
import { MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH } from "@tearleads/validators/util";
import {
  type ArtifactJson,
  encodeArtifactJson,
  type KeyingArtifactBound,
} from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import {
  crossSealedKeyring,
  MAX_INLINE_SEALED_LENGTH,
  SEALED_PART_LENGTH,
  type SealedKeyringCrossing,
} from "../documentContentKey/documentContentKeyWire";

/*
 * How a sealed container KEK keyring and a predecessor bridge cross into
 * `@tearleads/core`, whose `ContainerKeyingService` normalizes, hashes, and
 * measures them. Nothing here judges one.
 *
 * A bridge crosses whole. A sealed keyring holds one entry for each earlier
 * key epoch of its container, so its `sealed` text is megabytes at the last
 * epoch, more than a keying request carries: a long one crosses in parts
 * that the core measures, beside its keyring.
 */

type CheckRequest = NonNullable<
  Parameters<ContainerKeyingServiceClient["checkContainerKekSealedArtifact"]>[0]
>;
type SealedArtifact = NonNullable<CheckRequest["artifact"]>;
type MeasureResponse = ReturnType<
  ContainerKeyingServiceClient["measureSealedContainerKekKeyringPart"]
>;
/** What the core says the parts of a sealed text came to. */
export type SealedTextMeasure = NonNullable<MeasureResponse["measure"]>;

const KEYRING_RECORD_BOUND: KeyingArtifactBound = recordArtifactBound(
  "container KEK keyring",
);

const KEYRING_CROSSING: SealedKeyringCrossing = {
  inline: {
    maxLength: KEYRING_RECORD_BOUND.maxLength + MAX_INLINE_SEALED_LENGTH,
    refuseOversize: KEYRING_RECORD_BOUND.refuseOversize,
  },
  record: KEYRING_RECORD_BOUND,
  maxSealedLength: MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH,
};

const BRIDGE_BOUND: KeyingArtifactBound = recordArtifactBound(
  "container KEK predecessor bridge",
);

/** A bridge as an artifact: one record of scalar fields. */
export function bridgeArtifact(bridge: unknown): ArtifactJson {
  return encodeArtifactJson(bridge, BRIDGE_BOUND);
}

/**
 * What the core measures `sealed` to be, read in parts of `partLength`
 * characters, and how many bytes it decodes to: none for text that is no
 * base64. The core decides both; the parts only carry the text to it.
 */
export function measureSealedText(
  sealed: string,
  partLength = SEALED_PART_LENGTH,
): { readonly measure: SealedTextMeasure; readonly decodedBytes?: number } {
  // A lone surrogate is no base64, and a Protobuf string cannot hold one:
  // it crosses as the replacement character, which is no base64 either.
  const text = sealed.toWellFormed();
  let answer = containerKeyingClient.measureSealedContainerKekKeyringPart({
    text: text.slice(0, partLength),
  });
  for (let start = partLength; start < text.length; start += partLength) {
    const { measure } = answer;
    // Text that is no base64 stays none whatever follows it.
    if (measure === undefined || measure.invalid) break;
    answer = containerKeyingClient.measureSealedContainerKekKeyringPart({
      text: text.slice(start, start + partLength),
      before: measure,
    });
  }
  const { decodedBytes, measure } = answer;
  if (measure === undefined) {
    throw new Error("@tearleads/core answered without a measure");
  }
  return { measure, ...(decodedBytes === undefined ? {} : { decodedBytes }) };
}

/** A keyring, or an object with a keyring's `sealed`, as it crossed. */
export interface CrossedSealed {
  readonly artifact: ArtifactJson;
  /** The `sealed` text, where it crossed in parts. */
  readonly sealed?: string;
  /** What those parts came to. */
  readonly sealedInParts?: SealedTextMeasure;
}

/**
 * `value` as it crosses: whole, or with a stand-in for a `sealed` text too
 * long to, which is then measured in parts. The text is read once.
 */
export function crossSealed(value: unknown): CrossedSealed {
  const crossed = crossSealedKeyring(value, KEYRING_CROSSING);
  if (crossed.kind === "whole") return { artifact: crossed.keyring };
  return {
    artifact: crossed.keyring,
    sealed: crossed.sealed,
    sealedInParts: measureSealedText(crossed.sealed).measure,
  };
}

/**
 * Asks the core to hold a sealed artifact to what one is, and answers with
 * the byte length it accepted it at. A refusal is thrown.
 */
export function checkSealedArtifact(
  artifact: SealedArtifact,
  sealedInParts?: SealedTextMeasure,
): number {
  const { outcome } = containerKeyingClient.checkContainerKekSealedArtifact({
    artifact,
    ...(sealedInParts === undefined ? {} : { sealedInParts }),
  });
  if (outcome.case !== "byteLength") {
    return throwCoreRefusal(outcome.value);
  }
  return outcome.value;
}
