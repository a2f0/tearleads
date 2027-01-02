import { formatMiniAppDateTime } from "../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../labels";
import { compactId } from "./compactId";

const SELF_ATTRIBUTION_LABEL = "You";

export type ExplorerAttributionUserLabelResolver = (
  userId: string | null | undefined,
) => string | null;

interface ExplorerAttributionWriterIdentity {
  writerKeyFingerprint: string | null | undefined;
  writerUserId: string | null | undefined;
}

function trimNonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export function getExplorerAttributionUserLabel(input: {
  currentUserId: string | null | undefined;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  userId: string | null | undefined;
}): string | null {
  const userId = trimNonEmpty(input.userId);
  if (!userId) {
    return null;
  }

  const displayName = trimNonEmpty(
    input.profileDisplayNamesByUserId.get(userId),
  );
  if (displayName) {
    return displayName;
  }

  return userId === input.currentUserId ? SELF_ATTRIBUTION_LABEL : null;
}

export function getExplorerAttributionWriterLabel(
  identity: ExplorerAttributionWriterIdentity,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): string {
  const userLabel = resolveUserLabel?.(identity.writerUserId) ?? null;
  if (userLabel) {
    return userLabel;
  }

  const fingerprint = trimNonEmpty(identity.writerKeyFingerprint);
  return fingerprint ? compactId(fingerprint) : "";
}

export function getExplorerAttributionWriterTitle(
  identity: ExplorerAttributionWriterIdentity,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): string | undefined {
  const userId = trimNonEmpty(identity.writerUserId);
  const fingerprint = trimNonEmpty(identity.writerKeyFingerprint);
  if (!userId || !fingerprint) {
    return undefined;
  }

  const userLabel = resolveUserLabel?.(userId) ?? null;
  return userLabel
    ? `${userLabel} · ${userId} · ${fingerprint}`
    : `${userId} · ${fingerprint}`;
}

export function formatExplorerVerifiedDevice(
  deviceLabel: string | null | undefined,
  deviceId: string | null | undefined,
): string | null {
  const label = trimNonEmpty(deviceLabel);
  const id = trimNonEmpty(deviceId);
  if (label && id) return `${label} (${compactId(id)})`;
  if (label) return label;
  return id ? compactId(id) : null;
}

export function formatExplorerVerifiedActor(
  actor: {
    readonly deviceId?: string | null | undefined;
    readonly deviceLabel?: string | null | undefined;
    readonly keyFingerprint?: string | null | undefined;
    readonly userId?: string | null | undefined;
  },
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): { readonly label: string | null; readonly title: string | undefined } {
  const userId = trimNonEmpty(actor.userId);
  const fingerprint = trimNonEmpty(actor.keyFingerprint);
  const userLabel =
    (userId ? resolveUserLabel?.(userId) : null) ??
    (fingerprint ? compactId(fingerprint) : null) ??
    (userId ? compactId(userId) : null);
  if (!userLabel) {
    return { label: null, title: undefined };
  }
  const device = formatExplorerVerifiedDevice(
    actor.deviceLabel,
    actor.deviceId,
  );
  const label = device ? `${userLabel} · ${device}` : userLabel;
  const titleParts = [
    userLabel,
    userId,
    trimNonEmpty(actor.deviceLabel),
    trimNonEmpty(actor.deviceId),
    fingerprint,
  ].filter((part): part is string => part !== null);
  return {
    label,
    title: titleParts.length > 0 ? titleParts.join(" · ") : undefined,
  };
}

interface AttachmentEvent {
  readonly binderDeviceId: string | null;
  readonly binderDeviceLabel: string | null;
  readonly binderKeyFingerprint: string;
  readonly binderSignedAt: string;
  readonly binderUserId: string;
  readonly eventType: "attachment.bind" | "attachment.detach";
  readonly previousBindingId: string | null;
}

function getAttachmentEventAction(event: AttachmentEvent): string {
  if (event.eventType === "attachment.detach") {
    return EXPLORER_LABELS.blobBrowserProvenanceActionDetached;
  }
  return event.previousBindingId
    ? EXPLORER_LABELS.blobBrowserProvenanceActionReplaced
    : EXPLORER_LABELS.blobBrowserProvenanceActionBound;
}

/** What a row says of an attachment event, whichever side lists it. */
export function describeExplorerAttachmentEvent(
  event: AttachmentEvent,
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined,
) {
  const binder = formatExplorerVerifiedActor(
    {
      deviceId: event.binderDeviceId,
      deviceLabel: event.binderDeviceLabel,
      keyFingerprint: event.binderKeyFingerprint,
      userId: event.binderUserId,
    },
    resolveUserLabel,
  );
  return {
    action: getAttachmentEventAction(event),
    binderTitle: binder.title,
    boundBy: binder.label
      ? `${EXPLORER_LABELS.blobBrowserProvenanceBoundByPrefix} ${binder.label}`
      : null,
    signedAt: formatMiniAppDateTime(event.binderSignedAt, {
      emptyFallback: "",
    }),
  };
}

export function formatExplorerAccessEventEpoch(
  eventType: string,
  epoch: number,
  formatEpochLabel: (epoch: number) => string,
): string | null {
  if (
    epoch <= 0 ||
    eventType === "container.delete" ||
    eventType === "document.purge"
  ) {
    return null;
  }
  return formatEpochLabel(epoch);
}

function readDetailString(
  obj: ReadonlyMap<string, unknown>,
  key: string,
): string | null {
  const value = obj.get(key);
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function formatGrantSubject(
  obj: ReadonlyMap<string, unknown>,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): string | null {
  const subjectId = readDetailString(obj, "subjectId");
  if (!subjectId) return null;
  const subjectType = readDetailString(obj, "subjectType");
  const resolved =
    subjectType === "user"
      ? (resolveUserLabel?.(subjectId) ?? compactId(subjectId))
      : compactId(subjectId);
  return subjectType ? `${subjectType} ${resolved}` : resolved;
}

function parseDetailObject(
  detailJson: string,
): ReadonlyMap<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(detailJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return new Map(Object.entries(parsed));
  } catch {
    return null;
  }
}

export function extractExplorerAccessEventUserSubjectId(
  eventType: string,
  detailJson: string,
): string | null {
  if (eventType !== "container.grant" && eventType !== "container.revoke") {
    return null;
  }
  const obj = parseDetailObject(detailJson);
  if (!obj || readDetailString(obj, "subjectType") !== "user") {
    return null;
  }
  return readDetailString(obj, "subjectId");
}

function formatGrantDetail(
  obj: ReadonlyMap<string, unknown>,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): string | null {
  const subject = formatGrantSubject(obj, resolveUserLabel);
  const level = readDetailString(obj, "accessLevel");
  if (subject && level) return `${subject} (${level})`;
  return subject ?? level;
}

export function formatExplorerAccessEventDetail(
  eventType: string,
  detailJson: string,
  options?: {
    readonly containerNamesById?: ReadonlyMap<string, string> | undefined;
    readonly resolveUserLabel?:
      | ExplorerAttributionUserLabelResolver
      | undefined;
  },
): string | null {
  const obj = parseDetailObject(detailJson);
  if (!obj) return null;
  const resolveFolder = (id: string) =>
    options?.containerNamesById?.get(id) ?? compactId(id);
  switch (eventType) {
    case "container.grant":
      return formatGrantDetail(obj, options?.resolveUserLabel);
    case "container.revoke":
      return formatGrantSubject(obj, options?.resolveUserLabel);
    case "container.move": {
      const parentId = readDetailString(obj, "parentContainerId");
      return parentId ? `→ ${resolveFolder(parentId)}` : null;
    }
    case "container.create": {
      const slot = readDetailString(obj, "systemSlot");
      const parentId = readDetailString(obj, "parentContainerId");
      return slot ?? (parentId ? resolveFolder(parentId) : null);
    }
    case "container.rekey":
    case "container.recite": {
      const keyEpochId = readDetailString(obj, "containerKeyEpochId");
      return keyEpochId ? `key ${compactId(keyEpochId)}` : null;
    }
    case "document.link":
    case "document.unlink": {
      const containerId = readDetailString(obj, "containerId");
      return containerId ? resolveFolder(containerId) : null;
    }
    default:
      return null;
  }
}
