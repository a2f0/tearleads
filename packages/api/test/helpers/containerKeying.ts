import type {
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  KekRecipientKind,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import { parseUserRecipientKeyEpochId } from "@tearleads/crypto";
import type {
  AccessManifestBundleWire,
  ContainerKekParentRef,
} from "@tearleads/validators/request";

export type ContainerRecipientTarget =
  VerifiedContainerKekState["recipientTargets"][number];

export function createContainerKeyEpoch(input: {
  readonly containerKeyEpochId: string;
  readonly keyEpoch: number;
  readonly manifest: AccessManifestBundleWire;
  readonly parentKekState: VerifiedContainerKekState | null;
}): ContainerKeyEpoch {
  const manifest = input.manifest as unknown as VerifiedContainerAccessManifest;

  return {
    id: input.containerKeyEpochId,
    containerId: manifest.state.containerId,
    keyEpoch: input.keyEpoch,
    accessManifestHash: manifest.manifestHash,
    parentContainerKeyEpochId:
      input.parentKekState?.containerKeyEpochId ?? null,
    createdByEventHash: manifest.event.eventHash,
    createdByManifestHash: manifest.manifestHash,
  };
}

export function createContainerKeyWrap(input: {
  readonly containerKeyEpochId: string;
  readonly recipientId: string;
  readonly recipientKeyEpochId: string;
  readonly recipientKeyFingerprint: string;
  readonly recipientKind: KekRecipientKind;
  readonly wrapManifestHash: string;
}): ContainerKeyWrap {
  return {
    containerKeyEpochId: input.containerKeyEpochId,
    recipientKind: input.recipientKind,
    recipientId: input.recipientId,
    recipientKeyEpochId: input.recipientKeyEpochId,
    recipientKeyFingerprint: input.recipientKeyFingerprint,
    kemCipherText: `kem:${input.containerKeyEpochId}:${input.recipientId}`,
    wrappedKey: `wrapped:${input.containerKeyEpochId}:${input.recipientId}`,
    wrapManifestHash: input.wrapManifestHash,
  };
}

export function createContainerKeyWrapForRecipientTarget(input: {
  readonly containerKeyEpochId: string;
  readonly recipientTarget: ContainerRecipientTarget;
  readonly wrapManifestHash: string;
}): ContainerKeyWrap {
  return createContainerKeyWrap({
    containerKeyEpochId: input.containerKeyEpochId,
    recipientId: input.recipientTarget.recipientId,
    recipientKeyEpochId: input.recipientTarget.recipientKeyEpochId,
    recipientKeyFingerprint: input.recipientTarget.recipientKeyFingerprint,
    recipientKind: input.recipientTarget.recipientKind,
    wrapManifestHash: input.wrapManifestHash,
  });
}

export function buildTargetWraps(
  containerKeyEpochId: string,
  parentKekState: VerifiedContainerKekState | null,
  recipientTargets: readonly ContainerRecipientTarget[],
  wrapManifestHash: string,
): ContainerKeyWrap[] {
  return recipientTargets.map((target) => {
    const parent = target.recipientKind === "container" ? parentKekState : null;
    return createContainerKeyWrap({
      containerKeyEpochId,
      recipientKind: target.recipientKind,
      recipientId: parent?.containerId ?? target.recipientId,
      recipientKeyEpochId:
        parent?.containerKeyEpochId ?? target.recipientKeyEpochId,
      recipientKeyFingerprint:
        parent?.keyEpochHash ?? target.recipientKeyFingerprint,
      wrapManifestHash,
    });
  });
}

export function userRecipientKeysFromRecipientTargets(
  recipientTargets: readonly Pick<
    ContainerRecipientTarget,
    | "recipientId"
    | "recipientKeyEpochId"
    | "recipientKeyFingerprint"
    | "recipientKind"
  >[],
): ContainerUserRecipientKey[] {
  return recipientTargets
    .filter((target) => target.recipientKind === "user")
    .map((target) => {
      const parsed = parseUserRecipientKeyEpochId(target.recipientKeyEpochId);
      if (!parsed) {
        throw new Error(
          `Expected user recipientKeyEpochId, got ${target.recipientKeyEpochId}`,
        );
      }
      return {
        userId: target.recipientId,
        userDeviceStateHash: parsed.userDeviceStateHash,
        userKeyEpoch: parsed.userKeyEpoch,
        recipientKeyEpochId: target.recipientKeyEpochId,
        recipientKeyFingerprint: target.recipientKeyFingerprint,
      };
    });
}

export function userRecipientKeysFromKekTargets(
  kekState: VerifiedContainerKekState,
): ContainerUserRecipientKey[] {
  return userRecipientKeysFromRecipientTargets(kekState.recipientTargets);
}

/** The parent KEK citation a container mutation request carries. */
export function parentKekRef(
  state: Pick<
    VerifiedContainerKekState,
    "containerId" | "containerKeyEpochId" | "keyEpochHash"
  > | null,
): ContainerKekParentRef | null {
  return state
    ? {
        containerId: state.containerId,
        containerKeyEpochId: state.containerKeyEpochId,
        keyEpochHash: state.keyEpochHash,
      }
    : null;
}
