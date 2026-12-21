import type { EngineWasmContainerSummary } from "@tearleads/core/engine-wasm";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerContentsStore, ContainerNode } from "../../client";
import {
  deriveStableDocumentId,
  SELF_CONTACT_DOCUMENT_ID_PREFIX,
} from "../../data/documents/shared/stableDocumentId";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import { listEngineAllDocuments } from "../documents/engineDocumentList";
import { runEngineContainerDeletePurge } from "../org/engineContainerRemoteWorkflow";
import { mapEngineProjectionContainerToNode } from "./engineContainerMappers";

export interface EngineContainerOpsContext {
  readonly client: EngineClient;
  readonly findFreshNodeOrFallback: (
    containerId: string,
    fallback: ContainerNode,
  ) => Promise<ContainerNode>;
  readonly getApiBaseUrl: () => string | undefined;
  readonly getNodes: () => ReadonlyArray<ContainerNode>;
  readonly getReady: () => boolean;
  readonly getRuntime: () => ContainerContentsStoreRuntime;
  readonly getSummary: (
    containerId: string,
  ) => EngineWasmContainerSummary | undefined;
  readonly listSummaries: () => ReadonlyArray<EngineWasmContainerSummary>;
  readonly logError: (message: string, error: unknown) => void;
  readonly refreshLocalContainers: () => Promise<void>;
}

function resolveSystemContainerRootTarget(
  nodes: ReadonlyArray<ContainerNode>,
  runtime: ContainerContentsStoreRuntime,
): { readonly organizationId: string; readonly parentId: string } | null {
  const preferredRootId =
    runtime.state.containerId ?? runtime.auth.rootContainerId;
  const preferredOrgId =
    runtime.auth.organizationId ?? runtime.auth.defaultOrganizationId;
  const rootById = preferredRootId
    ? nodes.find((node) => node.id === preferredRootId)
    : undefined;
  const rootNode =
    rootById ??
    nodes.find(
      (node) =>
        node.parentId === null &&
        (!preferredOrgId || node.organizationId === preferredOrgId),
    ) ??
    nodes.find((node) => node.parentId === null);
  const parentId = rootNode?.id ?? preferredRootId;
  const organizationId = rootNode?.organizationId ?? preferredOrgId ?? "";
  if (!parentId) return null;
  return { organizationId, parentId };
}

function isLocalOnlySummary(summary: EngineWasmContainerSummary): boolean {
  return (
    !summary.metadataDocumentId &&
    !summary.serverCreatedAt &&
    (summary.syncState === undefined || summary.syncState === "local-only")
  );
}

function hasRemoteContainerBacking(
  summary: EngineWasmContainerSummary,
): boolean {
  return Boolean(summary.metadataDocumentId || summary.serverCreatedAt);
}

async function hasPendingContainerIntent(
  client: EngineClient,
  containerId: string,
): Promise<boolean> {
  const intentsRes = await client.dispatch({ method: "listLocalIntents" });
  return (
    intentsRes.kind === "localIntents" &&
    intentsRes.intents.some(
      (intent) =>
        intent.subjectId === containerId && intent.syncStatus !== "synced",
    )
  );
}

const SELF_SYSTEM_FIELD_KEYS = new Set([
  "encapsulationPublicKey",
  "isSelf",
  "userId",
]);

async function isUneditedEngineSelfContactDuplicate(
  client: EngineClient,
  localId: string,
  siblingDocumentIds: ReadonlySet<string>,
): Promise<boolean> {
  if (!localId.startsWith(SELF_CONTACT_DOCUMENT_ID_PREFIX)) return false;
  const canonicalDocumentId = await deriveStableDocumentId(localId);
  if (!siblingDocumentIds.has(canonicalDocumentId)) return false;
  const readRes = await client
    .dispatch({ localId, method: "readDocument" })
    .catch(() => null);
  if (readRes?.kind !== "documentRead") return false;
  const doc = readRes.document;
  if (
    doc.rows.length > 0 ||
    doc.attachments.length > 0 ||
    doc.text.trim().length > 0
  ) {
    return false;
  }
  return Object.entries(doc.fields).every(
    ([key, value]) =>
      SELF_SYSTEM_FIELD_KEYS.has(key) ||
      value === null ||
      (typeof value === "string" && value.trim() === ""),
  );
}

async function foldLocalContainerIntoRemoteSibling(
  ctx: EngineContainerOpsContext,
  containerId: string,
  siblingId: string,
): Promise<ContainerNode | null> {
  const [docs, siblingDocs] = await Promise.all([
    listEngineAllDocuments(ctx.client, { containerId }),
    listEngineAllDocuments(ctx.client, { containerId: siblingId }),
  ]);
  const siblingDocumentIds = new Set(
    siblingDocs
      .map((doc) => doc.documentId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  for (const doc of docs) {
    if (
      doc.documentId === null &&
      (await isUneditedEngineSelfContactDuplicate(
        ctx.client,
        doc.id,
        siblingDocumentIds,
      ))
    ) {
      const response = await ctx.client.dispatch({
        force: true,
        localId: doc.id,
        method: "deleteDocument",
        onlyIf: "never-sent",
      });
      // One that was registered since moves with the others.
      if (response.kind === "documentDeleted" && response.result.deleted) {
        continue;
      }
    }
    await ctx.client.dispatch({
      method: "relinkDocument",
      params: {
        localId: doc.id,
        sourceContainerId: containerId,
        targetContainerId: siblingId,
      },
    });
  }
  await runEngineContainerDeletePurge(
    ctx.client,
    { containerId, method: "deleteContainer" },
    "deleteContainer",
  );
  await ctx.refreshLocalContainers();
  return ctx.getNodes().find((node) => node.id === siblingId) ?? null;
}

export async function reslotEngineLocalSystemContainer(
  ctx: EngineContainerOpsContext,
  containerId: string,
  systemSlot: ContainerSystemSlot,
): Promise<ContainerNode | null> {
  try {
    await ctx.refreshLocalContainers();
    const current = ctx.getSummary(containerId);
    if (!current?.systemSlot || !current.parentId) return null;
    if (current.systemSlot === systemSlot) {
      return ctx.getNodes().find((node) => node.id === containerId) ?? null;
    }
    if (
      !isLocalOnlySummary(current) ||
      (await hasPendingContainerIntent(ctx.client, containerId))
    ) {
      return null;
    }
    const sibling = ctx
      .listSummaries()
      .find(
        (other) =>
          other.id !== containerId &&
          other.parentId === current.parentId &&
          other.systemSlot === systemSlot,
      );
    if (sibling) {
      return hasRemoteContainerBacking(sibling)
        ? foldLocalContainerIntoRemoteSibling(ctx, containerId, sibling.id)
        : null;
    }
    await ctx.client.dispatch({
      method: "upsertContainer",
      params: {
        ...(current.displayName !== null
          ? { displayName: current.displayName }
          : {}),
        effectiveAccessLevel: current.effectiveAccessLevel,
        ...(current.icon ? { icon: current.icon } : {}),
        id: current.id,
        ...(current.localCreatedAt
          ? { localCreatedAt: current.localCreatedAt }
          : {}),
        localUpdatedAt: new Date().toISOString(),
        organizationId: current.organizationId,
        parentId: current.parentId,
        rootLaneMember: current.rootLaneMember,
        systemSlot,
      },
    });
    await ctx.refreshLocalContainers();
    return ctx.getNodes().find((node) => node.id === containerId) ?? null;
  } catch (error) {
    ctx.logError("Failed to reslot local system container in engine", error);
    return null;
  }
}

export async function ensureEngineSystemContainer(
  ctx: EngineContainerOpsContext,
  systemSlot: ContainerSystemSlot,
  name: string,
  options?: Parameters<ContainerContentsStore["ensureSystemContainer"]>[2],
): Promise<ContainerNode | null> {
  const trimmedName = name.trim();
  if (trimmedName.length === 0) return null;
  try {
    if (!ctx.getReady()) await ctx.refreshLocalContainers();
    const runtime = ctx.getRuntime();
    const target = resolveSystemContainerRootTarget(ctx.getNodes(), runtime);
    if (!target) return null;
    const deferRemoteSync = options?.deferRemoteSync === true;
    const userId = runtime.auth.userId ?? undefined;
    const response = await ctx.client.dispatch({
      method: "ensureSystemContainer",
      params: {
        deferRemoteSync,
        ...(options?.icon !== undefined ? { icon: options.icon } : {}),
        name: trimmedName,
        organizationId: target.organizationId,
        parentId: target.parentId,
        promoteLocalOnly: !deferRemoteSync,
        systemSlot,
        ...(userId ? { userId } : {}),
      },
    });
    if (response.kind !== "systemContainerEnsured") return null;
    const fallback = mapEngineProjectionContainerToNode(
      response.result.container,
    );
    if (
      !response.result.created &&
      !response.result.promoted &&
      !response.result.intentEnqueued &&
      !response.result.metadataUpdated
    ) {
      return ctx.getNodes().find((node) => node.id === fallback.id) ?? fallback;
    }
    return ctx.findFreshNodeOrFallback(fallback.id, fallback);
  } catch (error) {
    ctx.logError("Failed to ensure system container in engine", error);
    return null;
  }
}
