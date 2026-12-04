import {
  BuildingsIcon,
  ChartBarIcon,
  ClipboardTextIcon,
  ClockCounterClockwiseIcon,
  UsersThreeIcon,
} from "../../components/icons/themedIcons";
import type { MiniAppSection } from "../../components/mini-app/MiniAppSectionNavigation";
import type { RootView } from "./routes";

export const ROOT_SECTIONS: ReadonlyArray<
  MiniAppSection<Exclude<RootView, "menu">>
> = [
  { icon: UsersThreeIcon, label: "Identities", view: "identities" },
  { icon: BuildingsIcon, label: "Organizations", view: "organizations" },
  { icon: ChartBarIcon, label: "Reports", view: "reports" },
  { icon: ClockCounterClockwiseIcon, label: "Jobs", view: "jobs" },
  { icon: ClipboardTextIcon, label: "Audit", view: "audit" },
];
