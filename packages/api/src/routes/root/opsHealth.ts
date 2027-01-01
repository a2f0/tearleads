import { getRootOpsHealthReportOperation } from "@tearleads/validators/operation";
import type { RootOpsHealthReportResponse } from "@tearleads/validators/response";
import { getOpsHealthReport } from "../../services/root/opsHealth";
import { createRootRouteBuilder, type RootRouterDeps } from "./shared";

export function createRootOpsHealthRoute(deps: RootRouterDeps) {
  const root = createRootRouteBuilder(deps);
  root.on(
    getRootOpsHealthReportOperation,
    (): Promise<RootOpsHealthReportResponse> =>
      getOpsHealthReport(deps.runtime),
  );
  return root.route;
}
