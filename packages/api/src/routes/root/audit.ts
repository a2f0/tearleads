import { listRootAuditEventsOperation } from "@tearleads/validators/operation";
import type { RootAuditEventsResponse } from "@tearleads/validators/response";
import {
  listAuditEvents,
  RootAuditError,
  resolveAuditSubject,
} from "../../services/root/audit";
import { queryParamsValidator } from "../../validators/queryParams";
import { createRootRouteBuilder, type RootRouterDeps } from "./shared";

export function createRootAuditRoute(deps: RootRouterDeps) {
  const { runtime } = deps;
  const root = createRootRouteBuilder(deps, RootAuditError);
  root.onQuery(
    listRootAuditEventsOperation,
    queryParamsValidator(listRootAuditEventsOperation.query, "Invalid query"),
    async ({ subjectId }) => ({
      filters: { subjectId },
      ...(subjectId === undefined
        ? {}
        : await resolveAuditSubject(runtime, subjectId)),
    }),
    ({ cursor, limit, subjectId }): Promise<RootAuditEventsResponse> =>
      listAuditEvents(runtime, {
        cursor,
        limit: limit === undefined ? undefined : Number(limit),
        subjectId,
      }),
  );
  return root.route;
}
