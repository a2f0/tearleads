import type { ApiClient } from "@tearleads/api-client";
import type {
  WorkflowRuntimeAuthInput,
  WorkflowRuntimeCryptoInput,
  WorkflowRuntimeGroups,
  WorkflowRuntimeInfraInput,
  WorkflowRuntimeStateInput,
  WorkflowRuntimeUtilInput,
} from "./runtimeInput";

export type HostWorkflowRuntimeUtilInput = Omit<
  WorkflowRuntimeUtilInput,
  "reportSecurityIncident"
>;

export interface WorkflowRuntimeInput
  extends Omit<WorkflowRuntimeGroups, "util"> {
  readonly util: HostWorkflowRuntimeUtilInput;
}

export type RuntimeListener = () => void;

export interface Runtime {
  readonly version: number;
  input(containerId?: string | null | undefined): WorkflowRuntimeInput;
  subscribe(listener: RuntimeListener): () => void;
}

export interface DocumentsRuntimeInfra
  extends Omit<WorkflowRuntimeInfraInput, "dbStatus"> {
  readonly dbStatus: string;
}

export interface DocumentsRuntimeUtil
  extends Omit<WorkflowRuntimeUtilInput, "logError"> {
  readonly deferAttachmentDetaches?: boolean;
  readonly logError?: WorkflowRuntimeUtilInput["logError"] | undefined;
}

export interface DocumentsRuntime {
  readonly apiClient: ApiClient;
  readonly auth: WorkflowRuntimeAuthInput;
  readonly crypto: WorkflowRuntimeCryptoInput;
  readonly infra: DocumentsRuntimeInfra;
  readonly state: WorkflowRuntimeStateInput;
  readonly util: DocumentsRuntimeUtil;
}

export interface ContainerContentsStoreRuntime {
  readonly apiClient: ApiClient;
  readonly auth: WorkflowRuntimeAuthInput;
  readonly crypto: WorkflowRuntimeCryptoInput;
  readonly infra: DocumentsRuntimeInfra;
  readonly state: WorkflowRuntimeStateInput;
  readonly util: DocumentsRuntimeUtil;
}
