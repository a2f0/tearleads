import { useCallback, useState } from "react";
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
import { formatByteLength } from "../../../utils/formatByteLength";
import { DATA_USAGE_LABELS } from "../../shared/dataUsageLabels";
import {
  type RootPageQuery,
  toRootPage,
  useRootPage,
} from "../organizations/useRootPage";
import { RootLoadMore, RootTable } from "../tables/RootTable";
import { ROOT_DATA_USAGE_COLUMNS } from "../tables/rootTableColumns";
import { useRootRefresh } from "../tables/useRootRefresh";
import { OrganizationSearchForm } from "./OrganizationSearchForm";

function ByteLengthText({ bytes }: { bytes: number }) {
  return (
    <MiniAppTableText title={`${bytes.toLocaleString()} bytes`}>
      {formatByteLength(bytes)}
    </MiniAppTableText>
  );
}
export function DataUsageReportView({
  onSelectOrganization,
}: {
  onSelectOrganization: (organizationId: string) => void;
}) {
  const root = useRootAdminClient();
  const [search, setSearch] = useState("");
  const request = useCallback(
    async (query: RootPageQuery) =>
      toRootPage(
        await root.listDataUsageReport({ search, ...query }),
        ({ organizations }) => ({ items: organizations }),
      ),
    [root, search],
  );
  const page = useRootPage(request);
  const { items, error, loading, refresh } = page;
  const { columns, visibleColumnIds } = useMiniAppColumnSet(
    ROOT_DATA_USAGE_COLUMNS,
  );
  useRootRefresh({ loading, refresh });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Data usage</h2>
      </MiniAppSectionHeading>
      <MiniAppStatus>
        {DATA_USAGE_LABELS.usageDefinition} Shared data is counted for each
        organization it is attributed to. Organizations are listed newest first.
      </MiniAppStatus>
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
        label="Data usage by organization"
      >
        {items.map(({ organization: org, dataUsage }) => (
          <MiniAppTableRow
            key={org.organizationId}
            interactive
            onActivate={() => onSelectOrganization(org.organizationId)}
          >
            <MiniAppColumnSetCells
              cells={{
                id: (
                  <MiniAppTableActionButton
                    onClick={() => onSelectOrganization(org.organizationId)}
                  >
                    {org.organizationId}
                  </MiniAppTableActionButton>
                ),
                documents: (
                  <ByteLengthText bytes={dataUsage.documents.byteLength} />
                ),
                blobs: <ByteLengthText bytes={dataUsage.blobs.byteLength} />,
                total: <ByteLengthText bytes={dataUsage.totalByteLength} />,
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
