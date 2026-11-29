import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { OrgManagerProvider } from "../../stores/org-manager/OrgManagerProvider";
import { AppWindow } from "../shared/gates/AppWindow";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import { OrgManager } from "./OrgManager";

export function OrgManagerApp() {
  const { domainScope } = useTearleadsRuntime().state;
  return (
    <LocalKeyringUnlockGate appName="Org Manager">
      <AppWindow key={domainScope.id} Provider={OrgManagerProvider}>
        <OrgManager />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
