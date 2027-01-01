import { fireEvent, within } from "@testing-library/react";
import { type ComponentProps, type ComponentType, useState } from "react";
import type {
  OpenPolicyVersion,
  SelectOrgManagerTab,
} from "../../../src/mini-apps/org-manager/hooks/useOrgManagerRoute";
import { PolicyHistorySection } from "../../../src/mini-apps/org-manager/policy-history/PolicyHistory";
import {
  type OrgManagerRoute,
  openOrgManagerPolicyVersion,
  readOrgManagerRouteSelection,
  selectOrgManagerRouteTab,
} from "../../../src/mini-apps/org-manager/routes";

/** What a page reads from Org Manager's route, and how it changes it. */
export interface RoutedPageProps {
  openPolicyVersion: OpenPolicyVersion;
  policyStateHash: string | null;
  selectTab: SelectOrgManagerTab;
  tab: string;
}

/** Holds the route a page gets from Org Manager's path, opened at a page. */
export function withOrgManagerRoute<Props extends object>(
  Page: ComponentType<Props>,
  initialRoute: Extract<OrgManagerRoute, { tab: string }>,
) {
  return function RoutedPage(props: Omit<Props, keyof RoutedPageProps>) {
    const [route, setRoute] = useState<OrgManagerRoute>(initialRoute);
    const routeProps: RoutedPageProps = {
      openPolicyVersion: (stateHash) =>
        setRoute((current) => openOrgManagerPolicyVersion(current, stateHash)),
      policyStateHash: readOrgManagerRouteSelection(route).policyStateHash,
      selectTab: (tab) =>
        setRoute((current) => selectOrgManagerRouteTab(current, tab)),
      tab: "tab" in route ? route.tab : initialRoute.tab,
    };
    return <Page {...({ ...props, ...routeProps } as unknown as Props)} />;
  };
}

/** The section with its open version, under a stand-in for the window's Back. */
export function RoutedPolicyHistorySection({
  initialStateHash = null,
  ...props
}: Omit<
  ComponentProps<typeof PolicyHistorySection>,
  "openStateHash" | "openVersion"
> & {
  initialStateHash?: string | null;
}) {
  const [stateHash, setStateHash] = useState(initialStateHash);
  return (
    <>
      <button onClick={() => setStateHash(null)} type="button">
        Back
      </button>
      <PolicyHistorySection
        {...props}
        openStateHash={stateHash}
        openVersion={setStateHash}
      />
    </>
  );
}

/** Presses the routed section's Back. */
export function leavePolicyVersion(scope: HTMLElement): void {
  fireEvent.click(within(scope).getByRole("button", { name: "Back" }));
}
