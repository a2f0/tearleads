import { fireEvent, within } from "@testing-library/react";
import { type ComponentProps, type ComponentType, useState } from "react";
import type { OpenPolicyHistoryRoute } from "../../../src/mini-apps/org-manager/hooks/useOrgManagerRoute";
import { PolicyHistorySection } from "../../../src/mini-apps/org-manager/policy-history/PolicyHistory";
import type { OrgManagerPolicyHistoryRoute } from "../../../src/mini-apps/org-manager/routes";

interface PolicyHistoryRouteProps {
  openPolicyHistoryRoute: OpenPolicyHistoryRoute;
  policyHistoryRoute: OrgManagerPolicyHistoryRoute | null;
}

/** Holds the policy history route a page gets from Org Manager's path. */
export function withPolicyHistoryRoute<Props extends PolicyHistoryRouteProps>(
  Page: ComponentType<Props>,
) {
  return function RoutedPage(
    props: Omit<Props, keyof PolicyHistoryRouteProps>,
  ) {
    const [policyHistoryRoute, setRoute] =
      useState<OrgManagerPolicyHistoryRoute | null>(null);
    return (
      <Page
        {...(props as Props)}
        openPolicyHistoryRoute={setRoute}
        policyHistoryRoute={policyHistoryRoute}
      />
    );
  };
}

/** The section on its own route, under a stand-in for the window's Back. */
export function RoutedPolicyHistorySection({
  initialStateHash = null,
  ...props
}: Omit<ComponentProps<typeof PolicyHistorySection>, "openRoute" | "route"> & {
  initialStateHash?: string | null;
}) {
  const [route, setRoute] = useState<OrgManagerPolicyHistoryRoute>({
    stateHash: initialStateHash,
  });
  return (
    <>
      <button onClick={() => setRoute({ stateHash: null })} type="button">
        Back
      </button>
      <PolicyHistorySection
        {...props}
        openRoute={(next) => setRoute(next ?? { stateHash: null })}
        route={route}
      />
    </>
  );
}

/** Presses the routed section's Back. */
export function leavePolicyVersion(scope: HTMLElement): void {
  fireEvent.click(within(scope).getByRole("button", { name: "Back" }));
}
