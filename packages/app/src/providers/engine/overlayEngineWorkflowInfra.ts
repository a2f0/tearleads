import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";

export interface EngineWorkflowInfraOverlay {
  readonly dbStatus: string;
  readonly execSql: RuntimeSnapshot["infra"]["execSql"];
}

/**
 * Projects the active Rust-engine `dbStatus`/`execSql` infrastructure overlay
 * onto a `Tearleads` workflow runtime snapshot so stores reading
 * `runtime.infra.dbStatus` do not observe `"idle"` when legacy SQLite is
 * disabled in `"rust-engine"` mode.
 */
export function withEngineWorkflowInfraOverlay<
  TRuntime extends {
    readonly infra: {
      readonly dbStatus: string;
      readonly execSql: RuntimeSnapshot["infra"]["execSql"];
    };
  },
>(runtime: TRuntime, overlay: EngineWorkflowInfraOverlay): TRuntime {
  if (
    runtime.infra.dbStatus === overlay.dbStatus &&
    runtime.infra.execSql === overlay.execSql
  ) {
    return runtime;
  }
  return {
    ...runtime,
    infra: {
      ...runtime.infra,
      dbStatus: overlay.dbStatus,
      execSql: overlay.execSql,
    },
  };
}
