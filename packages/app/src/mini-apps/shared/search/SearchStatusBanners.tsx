import type { DocumentIndexState } from "@tearleads/client-sdk";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import type { SearchQueryState } from "./searchQueryMachine";

export function SearchErrorBanners(props: {
  readonly backfillState: DocumentIndexState;
  readonly queryState: SearchQueryState;
}) {
  const { backfillState, queryState } = props;

  return (
    <>
      {backfillState.status === "error" ? (
        <MiniAppStatus role="alert" tone="error">
          {backfillState.message}
        </MiniAppStatus>
      ) : null}
      {queryState.status === "error" ? (
        <MiniAppStatus role="alert" tone="error">
          {queryState.message}
        </MiniAppStatus>
      ) : null}
    </>
  );
}
