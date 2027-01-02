import type { RootRevenuecatDisposition } from "@tearleads/validators/response";
import { useCallback, useState } from "react";
import {
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppSelect,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import {
  type RootPageQuery,
  toRootPage,
  useRootPage,
} from "../organizations/useRootPage";
import { RootLoadMore } from "../tables/RootTable";
import { useRootRefresh } from "../tables/useRootRefresh";
import { RevenuecatDeliveries } from "./RevenuecatDeliveries";

const DISPOSITION_OPTIONS: ReadonlyArray<{
  label: string;
  value: RootRevenuecatDisposition;
}> = [
  { label: "Unmatched or ignored", value: "both" },
  { label: "Unmatched only", value: "unmatched" },
  { label: "Ignored only", value: "ignored" },
];

function isDisposition(value: string): value is RootRevenuecatDisposition {
  return DISPOSITION_OPTIONS.some((option) => option.value === value);
}

export function RevenuecatReportView({
  onSelectIdentity,
  onSelectOrganization,
}: {
  onSelectIdentity: (userId: string) => void;
  onSelectOrganization: (organizationId: string) => void;
}) {
  const root = useRootAdminClient();
  const [disposition, setDisposition] =
    useState<RootRevenuecatDisposition>("both");
  const request = useCallback(
    async (query: RootPageQuery) =>
      toRootPage(
        await root.listRevenuecatEventsReport({ disposition, ...query }),
        ({ events }) => ({ items: events }),
      ),
    [disposition, root],
  );
  const page = useRootPage(request);
  const { items, error, loading, refresh } = page;
  useRootRefresh({ loading, refresh });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>RevenueCat webhooks</h2>
      </MiniAppSectionHeading>
      <MiniAppStatus>
        Deliveries that resolved to no organization, or that the webhook handler
        ignored, newest first by event time. A buyer who paid but never got sync
        usually shows up here.
      </MiniAppStatus>
      <MiniAppToolbar wrap>
        <MiniAppSelect
          aria-label="Deliveries to list"
          value={disposition}
          onChange={(event) => {
            if (isDisposition(event.target.value)) {
              setDisposition(event.target.value);
            }
          }}
        >
          {DISPOSITION_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </MiniAppSelect>
      </MiniAppToolbar>
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      {items.length === 0 ? (
        <MiniAppStatus>
          {loading ? "Loading deliveries..." : "No deliveries need attention."}
        </MiniAppStatus>
      ) : (
        <RevenuecatDeliveries
          deliveries={items}
          onSelectIdentity={onSelectIdentity}
          onSelectOrganization={onSelectOrganization}
        />
      )}
      <RootLoadMore label="Load more deliveries" page={page} />
    </MiniAppSection>
  );
}
