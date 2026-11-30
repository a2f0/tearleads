import type { RootOpsHealthReport } from "@tearleads/client-sdk";
import {
  ROOT_OPS_HEALTH_OVERDUE_MINUTES,
  ROOT_OPS_HEALTH_UPCOMING_DAYS,
} from "@tearleads/validators/response";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import {
  MiniAppInfoHeading,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppColumnSetCells,
  MiniAppTable,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import { formatRootTimestamp } from "../identities/rootDisplay";
import { ROOT_DOCUMENT_UPDATE_COUNT_COLUMNS } from "../tables/rootTableColumns";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import { type OpsHealthColumn, OpsHealthTable } from "./OpsHealthTable";
import { useRootOpsHealthReport } from "./useRootOpsHealthReport";

type Rows<Key extends keyof RootOpsHealthReport> =
  RootOpsHealthReport[Key] extends { rows: ReadonlyArray<infer Row> }
    ? Row
    : never;

const SEAT_SYNC_CONDITION_LABELS = {
  failing: "Failing",
  leaseExpired: "Lease lapsed",
  stalled: "Overdue",
} as const;

const date = (value: string | null) => formatRootTimestamp(value, "None");
const lastError = (value: string | null) => value ?? "None";

const SEAT_SYNC_COLUMNS: ReadonlyArray<OpsHealthColumn<Rows<"seatSync">>> = [
  {
    id: "condition",
    label: "Condition",
    cell: (row) =>
      row.conditions
        .map((condition) => SEAT_SYNC_CONDITION_LABELS[condition])
        .join(", "),
  },
  { id: "attempts", label: "Attempts", cell: (row) => row.attemptCount },
  {
    id: "revision",
    label: "Applied / desired",
    cell: (row) => `${row.appliedRevision} / ${row.desiredRevision}`,
  },
  {
    id: "next",
    label: "Next attempt",
    cell: (row) => date(row.nextAttemptAt),
  },
  {
    id: "synced",
    label: "Last synced",
    cell: (row) => formatRootTimestamp(row.lastSyncedAt),
  },
  {
    id: "error",
    label: "Last error",
    cell: (row) => lastError(row.lastError),
  },
];

const TRIAL_EXPIRY_COLUMNS: ReadonlyArray<
  OpsHealthColumn<Rows<"trialExpiry">>
> = [
  { id: "ended", label: "Trial ended", cell: (row) => date(row.trialEndsAt) },
  {
    id: "attempts",
    label: "Attempts",
    cell: (row) =>
      row.requiresAttention
        ? `${row.attemptCount} (needs attention)`
        : row.attemptCount,
  },
  {
    id: "next",
    label: "Next attempt",
    cell: (row) => date(row.nextAttemptAt),
  },
  {
    id: "error",
    label: "Last error",
    cell: (row) => lastError(row.lastError),
  },
];

const PURGE_COLUMNS: ReadonlyArray<OpsHealthColumn<Rows<"purges">>> = [
  {
    id: "state",
    label: "State",
    cell: (row) => (row.status === "deleting" ? "Claim lapsed" : "Not started"),
  },
  { id: "after", label: "Purge after", cell: (row) => date(row.purgeAfter) },
  {
    id: "started",
    label: "Purge started",
    cell: (row) => date(row.purgeStartedAt),
  },
];

const TRIALS_ENDING_COLUMNS: ReadonlyArray<
  OpsHealthColumn<Rows<"trialsEnding">>
> = [{ id: "ends", label: "Trial ends", cell: (row) => date(row.trialEndsAt) }];

const PURGES_DUE_COLUMNS: ReadonlyArray<OpsHealthColumn<Rows<"purgesDue">>> = [
  { id: "disabled", label: "Disabled", cell: (row) => date(row.disabledAt) },
  { id: "after", label: "Purge after", cell: (row) => date(row.purgeAfter) },
];

function DocumentUpdateCountsSection({
  section,
}: {
  section: RootOpsHealthReport["documentUpdateCounts"];
}) {
  const { columns, visibleColumnIds } = useMiniAppColumnSet(
    ROOT_DOCUMENT_UPDATE_COUNT_COLUMNS,
  );
  return (
    <>
      <MiniAppInfoHeading>Document update counts</MiniAppInfoHeading>
      <MiniAppStatus tone={section.triggerPresent ? undefined : "error"}>
        {section.triggerPresent
          ? "Trigger count_document_updates is active on document_updates."
          : "Trigger count_document_updates is missing or disabled on document_updates."}
      </MiniAppStatus>
      <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.inset}>
        <MiniAppTable aria-label="Document update counts" columns={columns}>
          {section.rows.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={columns.length}>
              No document update-count drift detected.
            </MiniAppTableEmptyRow>
          ) : (
            section.rows.map((row) => (
              <MiniAppTableRow key={row.documentId}>
                <MiniAppColumnSetCells
                  cells={{
                    document: (
                      <MiniAppTableText>{row.documentId}</MiniAppTableText>
                    ),
                    stored: (
                      <MiniAppTableText>{row.storedCount}</MiniAppTableText>
                    ),
                    actual: (
                      <MiniAppTableText>{row.actualCount}</MiniAppTableText>
                    ),
                  }}
                  columnIds={visibleColumnIds}
                />
              </MiniAppTableRow>
            ))
          )}
        </MiniAppTable>
      </MiniAppTableFrame>
      {section.truncated && (
        <MiniAppStatus>
          Showing the first {section.rows.length} documents; more match.
        </MiniAppStatus>
      )}
    </>
  );
}

export function OpsHealthReportView({
  onSelectOrganization,
}: {
  onSelectOrganization: (organizationId: string) => void;
}) {
  const { error, loading, refresh, report } = useRootOpsHealthReport();
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    refreshing: loading,
  });
  const overdue = `${ROOT_OPS_HEALTH_OVERDUE_MINUTES} minutes`;
  const upcoming = `${ROOT_OPS_HEALTH_UPCOMING_DAYS} days`;
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Operations health</h2>
      </MiniAppSectionHeading>
      <MiniAppStatus>
        Billing maintenance across every organization.
        {report && ` Generated ${formatRootTimestamp(report.generatedAt)}.`}
      </MiniAppStatus>
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      {report && (
        <>
          <OpsHealthTable
            sectionId="seat-sync"
            label="Seat sync"
            description={`Stripe seat syncs the worker retries: a failed last attempt, a sync due for more than ${overdue}, or a claim whose lease lapsed.`}
            empty="No seat sync problems."
            columns={SEAT_SYNC_COLUMNS}
            section={report.seatSync}
            onSelectOrganization={onSelectOrganization}
          />
          <OpsHealthTable
            sectionId="trial-expiry"
            label="Trial expiry"
            description={`Ended trials the expiry sweep failed on, or has not reached ${overdue} after they ended.`}
            empty="No trial expiry problems."
            columns={TRIAL_EXPIRY_COLUMNS}
            section={report.trialExpiry}
            onSelectOrganization={onSelectOrganization}
          />
          <OpsHealthTable
            sectionId="purges"
            label="Purges"
            description={`Disabled organizations whose purge has been due for more than ${overdue}, and purges whose claim lapsed.`}
            empty="No purge problems."
            columns={PURGE_COLUMNS}
            section={report.purges}
            onSelectOrganization={onSelectOrganization}
          />
          <OpsHealthTable
            sectionId="trials-ending"
            label="Trials ending soon"
            description={`Trials ending within ${upcoming}, soonest first.`}
            empty="No trials end soon."
            columns={TRIALS_ENDING_COLUMNS}
            section={report.trialsEnding}
            onSelectOrganization={onSelectOrganization}
          />
          <OpsHealthTable
            sectionId="purges-due"
            label="Purges due soon"
            description={`Disabled organizations whose purge falls due within ${upcoming}.`}
            empty="No purges fall due soon."
            columns={PURGES_DUE_COLUMNS}
            section={report.purgesDue}
            onSelectOrganization={onSelectOrganization}
          />
          <DocumentUpdateCountsSection section={report.documentUpdateCounts} />
        </>
      )}
    </MiniAppSection>
  );
}
