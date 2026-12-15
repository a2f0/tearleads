import { ORGANIZATION_TRASH_SLOT_NAMESPACE } from "@tearleads/validators/containerSystemSlot";
import type { ProvisionedSystemContainerSpec } from "../../workflows/registration";

export const DEFAULT_PROVISIONED_SYSTEM_CONTAINERS: ReadonlyArray<ProvisionedSystemContainerSpec> =
  [
    {
      icon: "theme:trash",
      name: "Trash",
      slotNamespace: ORGANIZATION_TRASH_SLOT_NAMESPACE,
    },
  ];
