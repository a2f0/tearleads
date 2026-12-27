import {
  ClockCounterClockwiseIcon,
  DevicesIcon,
  HardDriveIcon,
  IdentificationCardIcon,
  KeyIcon,
  LockIcon,
  ShieldCheckIcon,
  TrashIcon,
} from "../../components/icons/themedIcons";
import type { MiniAppSection } from "../../components/mini-app/MiniAppSectionNavigation";
import type { IdentityManagerView } from "./routes";

export const IDENTITY_MANAGER_SECTIONS: ReadonlyArray<
  MiniAppSection<Exclude<IdentityManagerView, "menu">>
> = [
  {
    icon: IdentificationCardIcon,
    label: "General",
    view: "general",
  },
  { icon: KeyIcon, label: "Recovery Key", view: "recovery-key" },
  { icon: LockIcon, label: "PIN Lock", view: "pin-lock" },
  { icon: ShieldCheckIcon, label: "Two-Factor", view: "two-factor" },
  {
    icon: DevicesIcon,
    label: "Devices",
    view: "devices",
  },
  {
    icon: ClockCounterClockwiseIcon,
    label: "Active Sessions",
    view: "active-sessions",
  },
  { icon: HardDriveIcon, label: "Local Data", view: "local-data" },
  { icon: TrashIcon, label: "Delete Account", view: "delete-account" },
];
