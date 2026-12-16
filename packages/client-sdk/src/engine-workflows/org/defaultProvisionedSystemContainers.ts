import { ORGANIZATION_TRASH_SLOT_NAMESPACE } from "@tearleads/validators/containerSystemSlot";

/**
 * An app-owned system container to provision atomically with a new organization
 * (e.g. a trash bin).
 */
export interface ProvisionedSystemContainerSpec {
  readonly slotNamespace: string;
  readonly name: string;
  readonly icon: string | null;
}

export const DEFAULT_PROVISIONED_SYSTEM_CONTAINERS: ReadonlyArray<ProvisionedSystemContainerSpec> =
  [
    {
      icon: "theme:trash",
      name: "Trash",
      slotNamespace: ORGANIZATION_TRASH_SLOT_NAMESPACE,
    },
  ];
