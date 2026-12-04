import { bytesToBase64 } from "@tearleads/encoding";
import type { OrganizationProvisioningResponse } from "@tearleads/validators/response";
import type { DocumentProjectorRegistryInput } from "../../data/documents/documentKinds";
import { persistedDocumentCreateStateFromResponse } from "../../data/documents/shared/responses";
import type { ExecSql, ExecSqlClientLike } from "../../data/sqlite/sqlSchema";
import { createExecSql } from "../../data/sqlite/sqlSchema";
import type { OrganizationProvisioningArtifacts } from "./organizationProvisioningArtifacts";
import { persistRegistrationBootstrapFromExecSql } from "./persistRegistrationBootstrap";
import {
  buildOrganizationProfileBootstrapInput,
  buildRosterProfileBootstrapInput,
} from "./profileBootstrapPersistence";
import type { ProvisionedContainerSeed } from "./provisionedContainerSeeds";
import type { ProvisionedStatePrimer } from "./provisionedStatePrimer";
import {
  provisioningAcknowledgedAccessHeads,
  provisioningDiscoveryHeads,
} from "./provisioningAcknowledgement";
import {
  principalPolicyBundleFromInitialGroupRequest,
  principalPolicyBundleFromInitialOrganizationRequest,
} from "./registrationPrincipalPolicyPersistence";

type PersistOrganizationProvisioningStateInput = Pick<
  OrganizationProvisioningArtifacts,
  | "bootstrap"
  | "initialAdminGroup"
  | "initialMemberGroup"
  | "initialOrganizationPolicy"
  | "organizationMetadataBootstrap"
  | "rootContainer"
  | "rootMetadataDocument"
  | "rootMetadataDocumentRequest"
  | "rosterProfileBootstrap"
  | "systemContainerBootstraps"
> & {
  /** @internal Runs inside the guarded bootstrap transaction, never after commit. */
  readonly completeProvisioningAttempt?:
    | ((execSql: ExecSql) => Promise<void>)
    | undefined;
  /** Forwarded to the bootstrap persist's in-mutex currency check. */
  readonly canStartDurableMutation?: (() => boolean) | undefined;
  /** @internal Forwarded to the bootstrap persist; test-only seam. */
  readonly onPersistQueued?: (() => void) | undefined;
  /**
   * The commit position to record for every seeded document: registration's,
   * or null for an additional organization, which reports none because
   * another session of its creator can edit those documents before this
   * device subscribes to them.
   */
  readonly commitLsn: string | null;
  readonly containerId: string;
  readonly dbClient: ExecSqlClientLike;
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly logError?:
    | ((message: string | Error, cause?: unknown) => void)
    | undefined;
  /** Seeds what the bootstrap proves once it commits. */
  readonly primeProvisionedState?: ProvisionedStatePrimer | undefined;
  readonly response: OrganizationProvisioningResponse;
};

type PersistBootstrapInput = Parameters<
  typeof persistRegistrationBootstrapFromExecSql
>[1];

/** The seed's update id when provisioning reports it committed. */
function committedCoreMetadataSeed(
  response: OrganizationProvisioningResponse,
  updateId?: string,
): string | undefined {
  return updateId !== undefined &&
    response.committedCoreMetadataUpdateIds.includes(updateId)
    ? updateId
    : undefined;
}

function buildCoreContainerBootstrapInput(
  response: OrganizationProvisioningResponse,
  container: OrganizationProvisioningResponse["organizationMetadataContainer"],
  bootstrap: Pick<
    OrganizationProvisioningArtifacts["rosterProfileBootstrap"],
    | "containerId"
    | "containerMetadataDocument"
    | "containerMetadataInitialUpdate"
    | "containerRequest"
    | "systemSlot"
  >,
): NonNullable<PersistBootstrapInput["organizationMetadataContainer"]> {
  return {
    accessEpoch: container.container.manifestHead.epoch,
    accessStateHash: container.container.manifestHead.manifestHash,
    containerId: bootstrap.containerId,
    createdAt: container.container.createdAt,
    metadataDocumentId: container.metadataDocument.id,
    metadataInitialUpdate: bootstrap.containerMetadataInitialUpdate,
    metadataSeedUpdateId: committedCoreMetadataSeed(
      response,
      bootstrap.containerRequest.initialMetadataSync.outgoingUpdates[0]?.id,
    ),
    metadataSnapshot: bytesToBase64(bootstrap.containerMetadataInitialUpdate),
    metadataState: persistedDocumentCreateStateFromResponse(
      bootstrap.containerMetadataDocument.plan,
      container.metadataDocument,
    ),
    systemSlot: bootstrap.systemSlot,
    updatedAt: container.container.updatedAt,
  };
}

function buildSystemContainersBootstrapInput(
  input: PersistOrganizationProvisioningStateInput,
): PersistBootstrapInput["systemContainers"] {
  const responses = input.response.systemContainers;
  if (responses.length === 0) {
    return;
  }
  const responseByContainerId = new Map(
    responses.map((response) => [response.container.containerId, response]),
  );
  const entries: NonNullable<PersistBootstrapInput["systemContainers"]> = [];
  for (const bootstrap of input.systemContainerBootstraps) {
    const response = responseByContainerId.get(bootstrap.containerId);
    if (!response) {
      continue;
    }
    entries.push({
      accessEpoch: response.container.manifestHead.epoch,
      accessStateHash: response.container.manifestHead.manifestHash,
      containerId: bootstrap.containerId,
      createdAt: response.container.createdAt,
      icon: bootstrap.icon,
      metadataDocumentId: response.metadataDocument.id,
      // Provisioning commits every system container's seed in its own
      // transaction, so a response that names the container committed it.
      metadataSeedUpdateId:
        bootstrap.containerRequest.initialMetadataSync.outgoingUpdates[0]?.id,
      metadataSnapshot: bytesToBase64(bootstrap.containerMetadataInitialUpdate),
      metadataState: persistedDocumentCreateStateFromResponse(
        bootstrap.containerMetadataDocument.plan,
        response.metadataDocument,
      ),
      name: bootstrap.name,
      systemSlot: bootstrap.systemSlot,
      updatedAt: response.container.updatedAt,
    });
  }
  return entries.length > 0 ? entries : undefined;
}

/** Every container the request created, with the head the response acknowledged. */
function provisionedContainerSeeds(
  input: PersistOrganizationProvisioningStateInput,
): ProvisionedContainerSeed[] {
  const { response } = input;
  const systemHeads = new Map(
    response.systemContainers.map(({ container }) => [
      container.containerId,
      container.manifestHead.manifestHash,
    ]),
  );
  return [
    {
      acknowledgedManifestHash: response.rootMetadataAccessStateHash,
      plan: input.rootContainer.plan,
    },
    {
      acknowledgedManifestHash:
        response.rosterProfileContainer?.container.manifestHead.manifestHash,
      plan: input.rosterProfileBootstrap.containerPlan.plan,
    },
    {
      acknowledgedManifestHash:
        response.organizationMetadataContainer.container.manifestHead
          .manifestHash,
      plan: input.organizationMetadataBootstrap.containerPlan.plan,
    },
    ...input.systemContainerBootstraps.map((bootstrap) => ({
      acknowledgedManifestHash: systemHeads.get(bootstrap.containerId),
      plan: bootstrap.containerPlan.plan,
    })),
  ];
}

async function buildProvisioningPersistenceArtifacts(
  input: PersistOrganizationProvisioningStateInput,
) {
  const acknowledgedAccessHeads = await provisioningAcknowledgedAccessHeads({
    expectedOrganizationId: input.rootContainer.plan.state.organizationId,
    expectedUserId: input.rootContainer.plan.event.signerUserId,
    organizationMetadata: {
      containerPlan: input.organizationMetadataBootstrap.containerPlan.plan,
      metadataDocumentPlan:
        input.organizationMetadataBootstrap.containerMetadataDocument.plan,
    },
    organizationProfileDocumentPlan:
      input.organizationMetadataBootstrap.organizationProfileDocument.plan,
    response: input.response,
    rootContainerPlan: input.rootContainer.plan,
    rootMetadataDocumentPlan: input.rootMetadataDocument.plan,
    rosterProfile: {
      containerPlan: input.rosterProfileBootstrap.containerPlan.plan,
      metadataDocumentPlan:
        input.rosterProfileBootstrap.containerMetadataDocument.plan,
    },
    rosterProfileDocumentPlan:
      input.rosterProfileBootstrap.profileDocument.plan,
    systemContainers: input.systemContainerBootstraps.map((bootstrap) => ({
      containerPlan: bootstrap.containerPlan.plan,
      metadataDocumentPlan: bootstrap.containerMetadataDocument.plan,
    })),
  });
  const [
    initialAdminGroupPolicy,
    initialMemberGroupPolicy,
    initialOrganizationPolicy,
  ] = await Promise.all([
    principalPolicyBundleFromInitialGroupRequest(input.initialAdminGroup),
    principalPolicyBundleFromInitialGroupRequest(input.initialMemberGroup),
    principalPolicyBundleFromInitialOrganizationRequest(
      input.initialOrganizationPolicy,
    ),
  ]);
  return {
    acknowledgedAccessHeads,
    // Discovery lists the seeded profile documents; their signed heads are the
    // ones this client just authored and the server acknowledged.
    authoredDiscoveryHeads: provisioningDiscoveryHeads([
      {
        plan: input.rosterProfileBootstrap.profileDocument.plan,
        response: input.response.rosterProfileDocument,
      },
      {
        plan: input.organizationMetadataBootstrap.organizationProfileDocument
          .plan,
        response: input.response.organizationProfileDocument,
      },
    ]),
    initialAdminGroupPolicy,
    initialMemberGroupPolicy,
    initialOrganizationPolicy,
    organizationMetadataContainer: buildCoreContainerBootstrapInput(
      input.response,
      input.response.organizationMetadataContainer,
      input.organizationMetadataBootstrap,
    ),
    organizationProfileDocument: buildOrganizationProfileBootstrapInput({
      containerId: input.organizationMetadataBootstrap.containerId,
      materializedDocument:
        input.organizationMetadataBootstrap.organizationProfileDocument,
      request:
        input.organizationMetadataBootstrap.organizationProfileDocumentRequest,
      response: input.response,
      snapshot: input.organizationMetadataBootstrap.organizationProfileSnapshot,
    }),
    rosterProfileContainer: input.response.rosterProfileContainer
      ? buildCoreContainerBootstrapInput(
          input.response,
          input.response.rosterProfileContainer,
          input.rosterProfileBootstrap,
        )
      : undefined,
    rosterProfileDocument: buildRosterProfileBootstrapInput({
      containerId: input.rosterProfileBootstrap.containerId,
      initialUpdate: input.rosterProfileBootstrap.profileDocumentInitialUpdate,
      materializedDocument: input.rosterProfileBootstrap.profileDocument,
      request: input.rosterProfileBootstrap.profileDocumentRequest,
      response: input.response,
    }),
    systemContainers: buildSystemContainersBootstrapInput(input),
  };
}

export async function persistOrganizationProvisioningState(
  input: PersistOrganizationProvisioningStateInput,
): Promise<boolean> {
  try {
    const artifacts = await buildProvisioningPersistenceArtifacts(input);
    const persisted = await persistRegistrationBootstrapFromExecSql(
      createExecSql(input.dbClient),
      {
        acknowledgedAccessHeads: artifacts.acknowledgedAccessHeads,
        authoredDiscoveryHeads: artifacts.authoredDiscoveryHeads,
        canStartDurableMutation: input.canStartDurableMutation,
        commitLsn: input.commitLsn,
        completeProvisioningAttempt: input.completeProvisioningAttempt,
        onPersistQueued: input.onPersistQueued,
        containerId: input.containerId,
        documentProjectors: input.documentProjectors,
        initialAdminGroupPolicy: artifacts.initialAdminGroupPolicy,
        initialMemberGroupPolicy: artifacts.initialMemberGroupPolicy,
        initialOrganizationPolicy: artifacts.initialOrganizationPolicy,
        organizationId: input.response.organizationId,
        // The provisioning response does not expose the root container's own
        // timestamps. Its metadata document is created in the same transaction,
        // so its server timestamp is the acknowledged remote anchor for the
        // locally persisted root row.
        rootContainerServerTimestamp:
          input.response.rootMetadataDocument.createdAt,
        rootMetadataAccessEpoch: input.response.rootMetadataAccessEpoch,
        rootMetadataAccessStateHash: input.response.rootMetadataAccessStateHash,
        rootMetadataDocumentId: input.response.rootMetadataDocumentId,
        rootMetadataInitialUpdate: input.bootstrap.initialUpdate,
        rootMetadataSeedUpdateId: committedCoreMetadataSeed(
          input.response,
          input.rootMetadataDocumentRequest.initialSync.outgoingUpdates[0]?.id,
        ),
        rootMetadataSnapshot: bytesToBase64(input.bootstrap.initialUpdate),
        rootMetadataState: persistedDocumentCreateStateFromResponse(
          input.rootMetadataDocument.plan,
          input.response.rootMetadataDocument,
        ),
        ...(artifacts.rosterProfileContainer
          ? { rosterProfileContainer: artifacts.rosterProfileContainer }
          : {}),
        organizationMetadataContainer: artifacts.organizationMetadataContainer,
        ...(artifacts.organizationProfileDocument
          ? {
              organizationProfileDocument:
                artifacts.organizationProfileDocument,
            }
          : {}),
        ...(artifacts.rosterProfileDocument
          ? { rosterProfileDocument: artifacts.rosterProfileDocument }
          : {}),
        ...(artifacts.systemContainers
          ? { systemContainers: artifacts.systemContainers }
          : {}),
        userId: input.response.userId,
      },
    );
    input.log?.(
      persisted
        ? "Local organization bootstrap persisted"
        : "Local organization bootstrap skipped: identity replaced",
    );
    if (persisted)
      await input.primeProvisionedState?.({
        containers: provisionedContainerSeeds(input),
        database: input.dbClient,
        isCurrent: input.canStartDurableMutation ?? (() => true),
        organizationId: input.response.organizationId,
        policies: {
          adminGroup: artifacts.initialAdminGroupPolicy,
          memberGroup: artifacts.initialMemberGroupPolicy,
          organization: artifacts.initialOrganizationPolicy,
        },
        rootContainerId: input.response.rootContainerId,
        userId: input.response.userId,
      });
    return persisted;
  } catch (error: unknown) {
    if (input.logError) {
      input.logError("Failed to persist registration data", error);
    } else {
      console.error("Failed to persist registration data:", error);
    }
    throw error;
  }
}
