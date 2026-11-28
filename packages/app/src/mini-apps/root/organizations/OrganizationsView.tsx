import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback, useState } from "react";
import { useKeyboardListNavigation } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppButton,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableCell,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { formatRootTimestamp } from "../identities/rootDisplay";
import { OrganizationSearchForm } from "../reports/OrganizationSearchForm";
import { useRootPage } from "./useRootPage";

const COLUMNS = [
  { id: "id", header: "Organization ID" },
  { id: "billing", header: "Billing", width: "7rem" },
  { id: "created", header: "Created", width: "10rem" },
];
export function OrganizationsView({
  onSelectOrganization,
}: {
  onSelectOrganization: (organizationId: string) => void;
}) {
  const tearleads = useTearleads();
  const [search, setSearch] = useState("");
  const request = useCallback(
    async (cursor: string | null) => {
      const result = await tearleads.root.listOrganizations({
        search,
        ...(cursor === null ? {} : { cursor }),
      });
      return result.ok
        ? {
            ok: true as const,
            data: {
              items: result.data.organizations,
              nextCursor: result.data.nextCursor,
            },
          }
        : result;
    },
    [search, tearleads],
  );
  const { items, error, loading, nextCursor, loadMore, refresh } =
    useRootPage(request);
  const keyboard = useKeyboardListNavigation({
    getItemKey: (org) => org.organizationId,
    items,
    primary: true,
  });
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    refreshing: loading,
  });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Organizations</h2>
      </MiniAppSectionHeading>
      <OrganizationSearchForm
        search={search}
        loading={loading}
        onSearch={setSearch}
        onRefresh={refresh}
      />
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      <MiniAppTableFrame className="mini-app-table-frame--bleed mini-app-table-frame--edges">
        <MiniAppTable
          {...keyboard.containerProps}
          aria-label="Organizations"
          columns={COLUMNS}
          ref={keyboard.setContainerNode}
        >
          {items.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={COLUMNS.length}>
              {loading ? "Loading organizations..." : "No organizations found."}
            </MiniAppTableEmptyRow>
          ) : (
            items.map((org, index) => (
              <MiniAppTableRow
                key={org.organizationId}
                interactive
                onActivate={() => onSelectOrganization(org.organizationId)}
              >
                <MiniAppTableCell>
                  <MiniAppTableActionButton
                    {...keyboard.getItemProps({
                      index,
                      key: org.organizationId,
                      onActivate: () =>
                        onSelectOrganization(org.organizationId),
                    })}
                    onClick={() => onSelectOrganization(org.organizationId)}
                  >
                    {org.organizationId}
                  </MiniAppTableActionButton>
                </MiniAppTableCell>
                <MiniAppTableCell>
                  <MiniAppTableText>
                    {org.billingStatus ?? "Missing"}
                  </MiniAppTableText>
                </MiniAppTableCell>
                <MiniAppTableCell>
                  <MiniAppTableText truncate={false}>
                    {formatRootTimestamp(org.createdAt)}
                  </MiniAppTableText>
                </MiniAppTableCell>
              </MiniAppTableRow>
            ))
          )}
        </MiniAppTable>
      </MiniAppTableFrame>
      {nextCursor !== null && (
        <MiniAppToolbar>
          <MiniAppButton disabled={loading} onClick={loadMore}>
            Load more
          </MiniAppButton>
        </MiniAppToolbar>
      )}
    </MiniAppSection>
  );
}
