import type { WorkflowRuntimeInput as RuntimeSnapshot } from "../workflows/shared/shellRuntimeTypes";

export interface EngineWorkflowInfraOverlay {
  readonly blobStore?: RuntimeSnapshot["infra"]["blobStore"] | undefined;
  readonly dbStatus: string;
  readonly execSql: RuntimeSnapshot["infra"]["execSql"];
}

/**
 * Projects the active Rust-engine `dbStatus`/`execSql`/`blobStore`
 * infrastructure overlay onto a `Tearleads` workflow runtime snapshot so
 * stores reading `runtime.infra` do not observe `"idle"` or an empty legacy
 * blob store when legacy SQLite is disabled in `"rust-engine"` mode.
 */
export function withEngineWorkflowInfraOverlay<
  TRuntime extends {
    readonly infra: {
      readonly blobStore?: RuntimeSnapshot["infra"]["blobStore"] | undefined;
      readonly dbStatus: string;
      readonly execSql: RuntimeSnapshot["infra"]["execSql"];
    };
  },
>(runtime: TRuntime, overlay: EngineWorkflowInfraOverlay): TRuntime {
  const nextBlobStore = overlay.blobStore ?? runtime.infra.blobStore;
  if (
    runtime.infra.dbStatus === overlay.dbStatus &&
    runtime.infra.execSql === overlay.execSql &&
    runtime.infra.blobStore === nextBlobStore
  ) {
    return runtime;
  }
  return {
    ...runtime,
    infra: {
      ...runtime.infra,
      ...(nextBlobStore !== undefined ? { blobStore: nextBlobStore } : {}),
      dbStatus: overlay.dbStatus,
      execSql: overlay.execSql,
    },
  };
}
