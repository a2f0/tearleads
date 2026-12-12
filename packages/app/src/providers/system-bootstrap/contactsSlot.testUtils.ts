import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type { ContainerNode } from "@tearleads/client-sdk";

type Slot = UserSystemContainer["systemSlot"];

/** The slot a first launch derives, from the root signing key. */
export const V1_SLOT =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Slot;
/** The slot every enrolled install derives, from the epoch-1 key. */
export const V2_SLOT =
  "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Slot;

/** A root child in `org-1`; a null slot makes the root itself. */
export function systemNode(input: {
  readonly id: string;
  readonly metadataReady?: boolean;
  readonly name?: string;
  readonly slot: Slot | null;
  readonly status: ContainerNode["syncState"]["status"];
}): ContainerNode {
  return {
    icon: "theme:address-book",
    id: input.id,
    kind: "container",
    metadataReady: input.metadataReady ?? true,
    name: input.name ?? "Contacts",
    organizationId: "org-1",
    parentId: input.slot === null ? null : "root-1",
    syncState: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: input.status,
    },
    systemSlot: input.slot,
  };
}

export const localNode = (id: string, slot: Slot) =>
  systemNode({ id, slot, status: "local-only" });
export const accountNode = (id: string, slot: Slot) =>
  systemNode({ id, slot, status: "synced" });
/** A listed folder whose metadata, and so its name, has not downloaded. */
export const unnamedAccountNode = (id: string, slot: Slot) =>
  systemNode({ id, metadataReady: false, name: "", slot, status: "synced" });

/**
 * The Contacts definition of an install. One that holds the root key derives
 * both slots once it has its keys (`current: "v2"`, the default) and only the
 * earlier one before (`"v1"`); a paired install derives v2 alone.
 */
export function contactsSpec(
  install: "seedBacked" | "paired" = "seedBacked",
  current: "v1" | "v2" = "v2",
): UserSystemContainer {
  return {
    icon: "theme:address-book",
    kind: "contacts",
    ...(install === "seedBacked" && current === "v2"
      ? { legacySystemSlots: [V1_SLOT] }
      : {}),
    name: "Contacts",
    provisionedAtOrganizationCreation: false,
    systemSlot: current === "v2" ? V2_SLOT : V1_SLOT,
  };
}
