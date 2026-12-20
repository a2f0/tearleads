import type { DomainSyncSnapshot } from "@tearleads/client-sdk";
import { type RenderResult, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { ExplorerOutgoingView } from "../../../src/mini-apps/explorer/detail/transfers/ExplorerOutgoingPanel";
import { ARCHIVE_NODE, uploadManager } from "./syncPanelFixtures";

export type OutgoingViewProps = ComponentProps<typeof ExplorerOutgoingView>;

const EMPTY_SNAPSHOT: DomainSyncSnapshot = {
  hasPendingWork: false,
  lanes: [],
  pumpActive: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

/** The Outgoing tab's view, from what its panel would have read. */
export function outgoingView(overrides: Partial<OutgoingViewProps> = {}) {
  const props: OutgoingViewProps = {
    billingBlockedOrganizationId: null,
    discardPendingWrites: () => undefined,
    error: null,
    isAuthenticated: true,
    loading: false,
    nodes: [ARCHIVE_NODE],
    online: true,
    openContainerInfoRoute: () => undefined,
    openDocument: () => undefined,
    openWriteQueueEntryRoute: () => undefined,
    organizationNamesById: new Map([
      ["custom-org", "Acme"],
      ["personal-org", "Personal"],
    ]),
    retryPendingWrites: () => undefined,
    selectedEntryKey: null,
    snapshot: EMPTY_SNAPSHOT,
    uploadManager: uploadManager(),
    writes: [],
    ...overrides,
  };
  return <ExplorerOutgoingView {...props} />;
}

export function renderOutgoingView(
  overrides: Partial<OutgoingViewProps> = {},
): RenderResult {
  return render(outgoingView(overrides));
}

/** The table row holding `element`, such as a row's open button. */
export function rowFor(element: HTMLElement): HTMLTableRowElement {
  const row = element.closest("tr");
  if (!(row instanceof HTMLTableRowElement)) {
    throw new Error("Expected the element to be inside a table row.");
  }
  return row;
}
