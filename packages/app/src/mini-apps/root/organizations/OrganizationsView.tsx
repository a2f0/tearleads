import { useCallback, useState } from "react";
import { useKeyboardListNavigation } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppColumnSetCells,
  MiniAppTableActionButton,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import { OrganizationSearchForm } from "../reports/OrganizationSearchForm";
import { RootLoadMore, RootTable, RootTimestamp } from "../tables/RootTable";
import { ROOT_ORGANIZATION_COLUMNS } from "../tables/rootTableColumns";
import { useRootRefresh } from "../tables/useRootRefresh";
import { type RootPageQuery, toRootPage, useRootPage } from "./useRootPage";

export function OrganizationsView({
  onSelectOrganization,
}: {
  onSelectOrganization: (organizationId: string) => void;
}) {
  const root = useRootAdminClient();
  const [search, setSearch] = useState("");
  const request = useCallback(
    async (query: RootPageQuery) =>
      toRootPage(
        await root.listOrganizations({ search, ...query }),
        ({ organizations }) => ({ items: organizations }),
      ),
    [root, search],
  );
  const page = useRootPage(request);
  const { items, error, loading, refresh } = page;
  const keyboard = useKeyboardListNavigation({
    getItemKey: (org) => org.organizationId,
    items,
    primary: true,
  });
  const { columns, visibleColumnIds } = useMiniAppColumnSet(
    ROOT_ORGANIZATION_COLUMNS,
  );
  useRootRefresh({ loading, refresh });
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
      <RootTable
        columns={columns}
        empty={loading ? "Loading organizations..." : "No organizations found."}
        frame="list"
        keyboard={keyboard}
        label="Organizations"
      >
        {items.map((org, index) => (
          <MiniAppTableRow
            key={org.organizationId}
            interactive
            onActivate={() => onSelectOrganization(org.organizationId)}
          >
            <MiniAppColumnSetCells
              cells={{
                id: (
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
                ),
                billing: (
                  <MiniAppTableText>
                    {org.billingStatus ?? "Missing"}
                  </MiniAppTableText>
                ),
                created: <RootTimestamp value={org.createdAt} />,
              }}
              columnIds={visibleColumnIds}
            />
          </MiniAppTableRow>
        ))}
      </RootTable>
      <RootLoadMore page={page} />
    </MiniAppSection>
  );
}
