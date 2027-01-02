import { expect, spyOn, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { act, fireEvent, within } from "@testing-library/react";
import type { ReactElement } from "react";
import {
  renderRootView,
  rootFailure,
} from "../../../../test/helpers/root/renderRootView";
import {
  ROOT_TEST_IDENTITIES,
  ROOT_TEST_ORGANIZATION,
} from "../../../../test/helpers/root/rootConsoleFixtures";
import { undoAfterEach } from "../../../../test/helpers/undoAfterEach";
import { AuditView } from "../audit/AuditView";
import * as OperatorNames from "../audit/useOperatorNames";
import { IdentitiesView } from "../identities/IdentitiesView";
import { compactRootIdentifier } from "../identities/rootDisplay";
import { OrganizationIdentities } from "../organizations/OrganizationIdentities";
import { OrganizationsView } from "../organizations/OrganizationsView";
import { DataUsageReportView } from "../reports/DataUsageReportView";
import { OrganizationRevenuecatEvents } from "../revenuecat/OrganizationRevenuecatEvents";
import { RevenuecatReportView } from "../revenuecat/RevenuecatReportView";

const restores = undoAfterEach();
const { organization } = ROOT_TEST_ORGANIZATION;
const SUBJECT_ID = organization.organizationId;
const IDS = [
  "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb",
] as const;

const ignore = () => undefined;
// Every list of identities shows the signing key, shortened.
const signingKey = (id: string) => id.replaceAll("-", "");
const shownKey = (id: string) => compactRootIdentifier(signingKey(id));
const identity = (id: string) => ({
  ...ROOT_TEST_IDENTITIES[1],
  signingKeyFingerprint: signingKey(id),
  userId: id,
});
const delivery = (id: string) => ({
  appUserId: "buyer",
  eventId: id,
  eventTimestamp: null,
  eventType: id,
  id,
  organizationId: null,
  outcome: "ignored",
});

interface Listing {
  /** What every request for a page says, besides the page's cursor. */
  readonly args?: ReadonlyArray<unknown>;
  readonly empty: string;
  readonly loading: string;
  readonly method: keyof Tearleads["root"];
  readonly more?: string;
  readonly query?: object;
  readonly rows: (id: string) => object;
  /** How a row shows its id. */
  readonly shown?: (id: string) => string | RegExp;
  readonly view: ReactElement;
}

const LISTINGS: Record<string, Listing> = {
  "audit trail": {
    empty: "No audit events.",
    loading: "Loading audit events...",
    method: "listAuditEvents",
    query: { subjectId: SUBJECT_ID },
    rows: (id) => ({
      events: [
        {
          action: "root.access.grant",
          actorSigningKeyFingerprint: null,
          actorUserId: null,
          filter: id,
          id,
          occurredAt: "2026-10-22T12:00:00.000Z",
          sourceIpAddress: null,
          targetOrganizationId: null,
          targetUserId: null,
        },
      ],
      operatorOrganizationId: organization.organizationId,
    }),
    view: (
      <AuditView
        onSelectIdentity={ignore}
        onSelectOrganization={ignore}
        onSubjectChange={ignore}
        subjectId={SUBJECT_ID}
      />
    ),
  },
  "data usage report": {
    empty: "No organizations found.",
    loading: "Loading organizations...",
    method: "listDataUsageReport",
    query: { search: "" },
    rows: (organizationId) => ({
      organizations: [
        {
          dataUsage: {
            blobs: { byteLength: 1 },
            documents: { byteLength: 1 },
            totalByteLength: 2,
          },
          organization: { ...organization, organizationId },
        },
      ],
    }),
    view: <DataUsageReportView onSelectOrganization={ignore} />,
  },
  "deliveries of an organization": {
    args: [SUBJECT_ID],
    empty: "No RevenueCat deliveries.",
    loading: "Loading deliveries...",
    method: "listOrganizationRevenuecatEvents",
    more: "Load more deliveries",
    rows: (id) => ({ events: [delivery(id)] }),
    shown: (id) => new RegExp(`· ${id} ·`),
    view: (
      <OrganizationRevenuecatEvents
        detailLoading={false}
        onRefreshDetail={ignore}
        onSelectIdentity={ignore}
        organizationId={SUBJECT_ID}
      />
    ),
  },
  "deliveries report": {
    empty: "No deliveries need attention.",
    loading: "Loading deliveries...",
    method: "listRevenuecatEventsReport",
    more: "Load more deliveries",
    query: { disposition: "both" },
    rows: (id) => ({ events: [delivery(id)] }),
    shown: (id) => new RegExp(`· ${id} ·`),
    view: (
      <RevenuecatReportView
        onSelectIdentity={ignore}
        onSelectOrganization={ignore}
      />
    ),
  },
  identities: {
    empty: "No identities found.",
    loading: "Loading identities...",
    method: "listIdentities",
    rows: (userId) => ({ identities: [identity(userId)] }),
    shown: shownKey,
    view: <IdentitiesView onSelectIdentity={ignore} />,
  },
  "identities of an organization": {
    args: [SUBJECT_ID],
    empty: "No roster identities.",
    loading: "Loading identities...",
    method: "listOrganizationIdentities",
    more: "Load more identities",
    rows: (userId) => ({
      identities: [
        { identity: identity(userId), roster: { status: "active" } },
      ],
    }),
    shown: shownKey,
    view: (
      <OrganizationIdentities
        onSelectIdentity={ignore}
        organizationId={SUBJECT_ID}
      />
    ),
  },
  organizations: {
    empty: "No organizations found.",
    loading: "Loading organizations...",
    method: "listOrganizations",
    query: { search: "" },
    rows: (organizationId) => ({
      organizations: [{ ...organization, organizationId }],
    }),
    view: <OrganizationsView onSelectOrganization={ignore} />,
  },
};

for (const [name, listing] of Object.entries(LISTINGS)) {
  const { args = [], more = "Load more", query = {}, rows } = listing;
  const shown = listing.shown ?? ((id: string) => id);
  const [first, second] = IDS;

  test(`${name}: pages through its rows, and starts over on Refresh`, async () => {
    restores.push(
      spyOn(OperatorNames, "useOperatorNames").mockReturnValue({
        status: "unknown",
      }),
    );
    const { refresh, refreshState, sent, sentAt, view } = renderRootView(
      restores,
      listing.view,
      [listing.method],
    );
    expect(view.getByText(listing.loading)).toBeTruthy();
    expect(refreshState()).toEqual({ disabled: true, refreshing: true });
    expect(view.queryByRole("button", { name: more })).toBeNull();

    await sentAt(0).answer({
      data: { ...rows(first), nextCursor: "next" },
      ok: true,
    });
    expect(view.getByText(shown(first))).toBeTruthy();
    expect(refreshState()).toEqual({ disabled: false, refreshing: false });

    const loadMore = within(view.container).getByRole<HTMLButtonElement>(
      "button",
      {
        name: more,
      },
    );
    fireEvent.click(loadMore);
    expect(loadMore.disabled).toBe(true);
    expect(view.getByText(shown(first))).toBeTruthy();
    await sentAt(1).answer({
      data: { ...rows(second), nextCursor: null },
      ok: true,
    });
    expect(view.getByText(shown(first))).toBeTruthy();
    expect(view.getByText(shown(second))).toBeTruthy();
    expect(view.queryByRole("button", { name: more })).toBeNull();

    await refresh();
    expect(view.queryByText(shown(first))).toBeNull();
    await sentAt(2).answer(rootFailure);
    expect(view.getByText(rootFailure.message)).toBeTruthy();
    expect(view.getByText(listing.empty)).toBeTruthy();

    expect(sent.map((request) => request.args)).toEqual([
      [...args, query],
      [...args, { ...query, cursor: "next" }],
      [...args, query],
    ]);
  });
}

test("the arrow keys move between rows, and Enter opens one", async () => {
  const keyboards: ReadonlyArray<
    [keyof typeof LISTINGS, (onSelect: (id: string) => void) => ReactElement]
  > = [
    ["identities", (open) => <IdentitiesView onSelectIdentity={open} />],
    [
      "identities of an organization",
      (open) => (
        <OrganizationIdentities
          onSelectIdentity={open}
          organizationId={SUBJECT_ID}
        />
      ),
    ],
    [
      "organizations",
      (open) => <OrganizationsView onSelectOrganization={open} />,
    ],
  ];
  for (const [name, element] of keyboards) {
    const listing = LISTINGS[name];
    if (!listing) throw new Error(`No listing named ${name}`);
    const opened: string[] = [];
    const { sentAt, view } = renderRootView(
      restores,
      element((id) => opened.push(id)),
      [listing.method],
    );
    await sentAt(0).answer({
      data: { ...listing.rows(IDS[0]), nextCursor: "next" },
      ok: true,
    });
    fireEvent.click(view.getByRole("button", { name: /^Load more/ }));
    await sentAt(1).answer({
      data: { ...listing.rows(IDS[1]), nextCursor: null },
      ok: true,
    });
    // The pane's own shortcuts focus the table that says it is the main one.
    expect(
      view.getByRole("table").getAttribute("data-keyboard-pane-primary"),
    ).toBe("true");
    const [firstLink] = view
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.querySelector("button"));
    act(() => firstLink?.focus());
    for (const key of ["ArrowDown", "Enter"]) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    }
    expect(opened).toEqual([IDS[1]]);
    view.unmount();
  }
});
