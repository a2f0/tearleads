import {
  type ContainerNode,
  type EngineSliceParamsMap,
  type EngineSliceStateMap,
  type EngineSliceView,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import type { ContainerAccessLevel } from "@tearleads/crypto";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

function parseAccessLevel(value: string): ContainerAccessLevel | undefined {
  if (value === "read" || value === "write" || value === "admin") {
    return value;
  }
  return undefined;
}

/**
 * Projects Rust `"explorer"` slice container summaries into the `ContainerNode`
 * representation expected by Explorer presentation and provisioning helpers.
 *
 * When `options.readOnly` is true (mutations still target the legacy store
 * while legacy SQLite is disabled), nodes clamp to `"read"` so UI write
 * controls fail closed. Matching legacy nodes preserve `primaryDocumentId` and
 * `syncState` until `EngineWasmContainerSummary` carries those fields directly.
 */
export function mapEngineContainersToExplorerNodes(
  containers: EngineSliceStateMap["explorer"]["containers"],
  options?: {
    readonly legacyNodesById?: ReadonlyMap<string, ContainerNode> | undefined;
    readonly readOnly?: boolean | undefined;
  },
): ReadonlyArray<ContainerNode> {
  const readOnly = options?.readOnly === true;
  const legacyNodesById = options?.legacyNodesById;
  return containers.map((summary) => {
    const legacy = legacyNodesById?.get(summary.id);
    return {
      createdAt: summary.localCreatedAt ?? null,
      effectiveAccessLevel: readOnly
        ? "read"
        : parseAccessLevel(summary.effectiveAccessLevel),
      icon: summary.icon ?? null,
      id: summary.id,
      kind: "container",
      metadataDocumentId: summary.metadataDocumentId ?? null,
      metadataReady: summary.displayName !== null,
      name: summary.displayName ?? "",
      organizationId: summary.organizationId,
      parentId: summary.parentId,
      primaryDocumentId: legacy?.primaryDocumentId ?? null,
      rootLaneMember: summary.rootLaneMember,
      syncState: legacy?.syncState ?? syncedContainerDocumentObjectSyncState,
      systemSlot:
        summary.systemSlot !== null && isContainerSystemSlot(summary.systemSlot)
          ? summary.systemSlot
          : null,
      updatedAt: summary.localUpdatedAt,
    };
  });
}

/**
 * Subscribes to the live SQLite-backed Rust `"explorer"` ViewModel slice when
 * `EngineProvider` has an open `EngineClient`, or returns `null` in legacy mode.
 */
export function useExplorerEngineSlice(
  params?: EngineSliceParamsMap["explorer"],
): EngineSliceView<"explorer"> | null {
  return useOptionalEngineSlice("explorer", params);
}
