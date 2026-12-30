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

export function formatExplorerAttachmentEventAction(
  event: {
    readonly eventType: "attachment.bind" | "attachment.detach";
    readonly previousBindingId: string | null;
  },
  labels: {
    readonly bound: string;
    readonly detached: string;
    readonly replaced: string;
  },
): string {
  if (event.eventType === "attachment.detach") return labels.detached;
  return event.previousBindingId ? labels.replaced : labels.bound;
}
