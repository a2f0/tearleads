import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import type {
  SearchBackfillState,
  SearchQueryState,
} from "../model/searchStateMachine";

export function SearchErrorBanners(props: {
  readonly backfillState: SearchBackfillState;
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
