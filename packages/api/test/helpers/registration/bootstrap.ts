import { toFingerprint } from "@tearleads/crypto";
import type {
  ContainerMutationRequest,
  CreateOrganizationGroupRequest,
  ProvisionedDocumentRequest,
  ProvisionedSystemContainerRequest,
} from "@tearleads/validators/request";
import {
  createOptionalProvisionedDocumentFixture,
  createProvisionedDocumentFixture,
  createProvisionedMetadataContainerFixture,
  createProvisionedTrashFixture,
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationSystemSlot,
  deriveRosterProfileContainerSystemSlot,
} from "../provisionedSystemContainer";
import {
  childContainerProjectionFromArtifacts,
  createChildContainerArtifacts,
} from "./childContainer";
import { createRootMetadataDocumentRequest } from "./metadataDocument";
import {
  createRegistrationMetadataRoot,
  createRegistrationRosterProfileRoot,
} from "./metadataRoot";
import { createRootContainerArtifacts } from "./rootContainer";
import { rootContainerProjectionFromArtifacts } from "./rootProjection";
import { createSignerDeviceId } from "./signing";

interface RegistrationBootstrapInput {
  adminGroup?: CreateOrganizationGroupRequest | undefined;
  artifactSigner?:
    | {
        readonly signerDeviceId: string;
        readonly signingPrivateKey: Uint8Array;
        readonly signingPublicKey: Uint8Array;
      }
    | undefined;
  encapsulationPublicKey: Uint8Array;
  includeTrashSystemContainer?: boolean | undefined;
  // Gives org metadata a Members read grant.
  memberGroup?: CreateOrganizationGroupRequest | undefined;
  organizationId: string;
  organizationMetadataContainerId?: string | undefined;
  organizationProfileDocumentId?: string | undefined;
  rosterProfileContainerId?: string | undefined;
  rosterProfileDocumentId?: string | undefined;
  rootContainerId: string;
  signingPrivateKey: Uint8Array;
  signingPublicKey: Uint8Array;
  userId: string;
}

interface RegistrationBootstrap {
  initialRosterProfileContainer?: ProvisionedSystemContainerRequest | undefined;
  initialRosterProfileDocument?: ProvisionedDocumentRequest | undefined;
  initialOrganizationMetadataContainer: ProvisionedSystemContainerRequest;
  initialOrganizationProfileDocument?: ProvisionedDocumentRequest | undefined;
  initialRootContainer: ContainerMutationRequest;
  initialRootMetadataDocument: ProvisionedDocumentRequest;
  initialSystemContainers?: ProvisionedSystemContainerRequest[] | undefined;
  rootMetadataDocumentId: string;
}

export async function createRegistrationBootstrap(
  input: RegistrationBootstrapInput,
): Promise<RegistrationBootstrap> {
  const rootMetadataDocumentId = crypto.randomUUID();
  const signerPublicKey =
    input.artifactSigner?.signingPublicKey ?? input.signingPublicKey;
  const signerPrivateKey =
    input.artifactSigner?.signingPrivateKey ?? input.signingPrivateKey;
  const signerKeyFingerprint = await toFingerprint(signerPublicKey);
  const signerDeviceId =
    input.artifactSigner?.signerDeviceId ??
    createSignerDeviceId(signerKeyFingerprint);
  const documentAuthor = {
    organizationId: input.organizationId,
    signerDeviceId,
    signerKeyFingerprint,
    signingPrivateKey: signerPrivateKey,
    userId: input.userId,
  };
  const rootContainer = await createRootContainerArtifacts({
    adminGroup: input.adminGroup,
    encapsulationPublicKey: input.encapsulationPublicKey,
    organizationId: input.organizationId,
    rootContainerId: input.rootContainerId,
    rootMetadataDocumentId,
    signerDeviceId,
    signerKeyFingerprint,
    signingPrivateKey: signerPrivateKey,
    userId: input.userId,
  });
  const rootContainerProjection =
    rootContainerProjectionFromArtifacts(rootContainer);
  const rootMetadataDocument = await createRootMetadataDocumentRequest({
    ...documentAuthor,
    containerKey: rootContainer.containerKey,
    containerProjection: rootContainerProjection,
    rootMetadataDocumentId,
  });
  const initialRootMetadataDocument = await createProvisionedDocumentFixture({
    ...documentAuthor,
    containerProjection: rootContainerProjection,
    document: rootMetadataDocument,
    documentId: rootMetadataDocumentId,
    fixtureLabel: "root-metadata",
    initialName: "/",
  });
  async function provisionChildWithMetadata(systemSlot: string) {
    const child = await createChildContainerArtifacts({
      metadataDocumentId: crypto.randomUUID(),
      parent: rootContainer,
      parentProjection: rootContainerProjection,
      signerDeviceId,
      signerKeyFingerprint,
      signingPrivateKey: signerPrivateKey,
      systemSlot,
      userId: input.userId,
    });
    const projection = childContainerProjectionFromArtifacts({
      child,
      parentProjection: rootContainerProjection,
    });
    const metadataDocument = await createRootMetadataDocumentRequest({
      ...documentAuthor,
      containerKey: child.containerKey,
      containerProjection: projection,
      rootMetadataDocumentId: child.metadataDocumentId,
    });
    return { child, metadataDocument, projection, systemSlot };
  }
  const trash = input.includeTrashSystemContainer
    ? await provisionChildWithMetadata(
        await deriveOrganizationSystemSlot(
          "tearleads.trash",
          input.organizationId,
        ),
      )
    : undefined;
  const trashSystemContainer = trash
    ? await createProvisionedTrashFixture({
        ...documentAuthor,
        container: trash.child.request,
        containerProjection: trash.projection,
        metadataDocument: trash.metadataDocument,
        metadataDocumentId: trash.child.metadataDocumentId,
      })
    : undefined;
  const roster = input.rosterProfileDocumentId
    ? await (async () => {
        const root = await createRegistrationRosterProfileRoot({
          ...input,
          signerDeviceId,
          signerKeyFingerprint,
          signingPrivateKey: signerPrivateKey,
        });
        const metadataDocument = await createRootMetadataDocumentRequest({
          ...documentAuthor,
          containerKey: root.containerKey,
          containerProjection: root.projection,
          rootMetadataDocumentId: root.metadataDocumentId,
        });
        return {
          root,
          metadataDocument,
          systemSlot: await deriveRosterProfileContainerSystemSlot(
            input.organizationId,
          ),
        };
      })()
    : undefined;
  const initialRosterProfileContainer = roster
    ? await createProvisionedMetadataContainerFixture({
        ...documentAuthor,
        container: roster.root.request,
        containerProjection: roster.root.projection,
        documentId: roster.root.metadataDocumentId,
        fixtureLabel: "roster-profile-container-metadata",
        initialName: "Roster Profiles",
        metadataDocument: roster.metadataDocument,
        systemSlot: roster.systemSlot,
      })
    : undefined;
  const rosterProfileDocument =
    input.rosterProfileDocumentId && roster
      ? await createRootMetadataDocumentRequest({
          ...documentAuthor,
          containerKey: roster.root.containerKey,
          containerProjection: roster.root.projection,
          rootMetadataDocumentId: input.rosterProfileDocumentId,
        })
      : undefined;
  const initialRosterProfileDocument =
    await createOptionalProvisionedDocumentFixture({
      ...documentAuthor,
      containerProjection: roster?.root.projection,
      document: rosterProfileDocument,
      documentId: input.rosterProfileDocumentId,
      fixtureLabel: "roster-profile",
      initialName: "You",
    });
  const organizationMetadataContainer = await createRegistrationMetadataRoot({
    ...input,
    signerDeviceId,
    signerKeyFingerprint,
    signingPrivateKey: signerPrivateKey,
  });
  const organizationMetadataContainerProjection =
    organizationMetadataContainer.projection;
  const organizationMetadataContainerDocument =
    await createRootMetadataDocumentRequest({
      ...documentAuthor,
      containerKey: organizationMetadataContainer.containerKey,
      containerProjection: organizationMetadataContainerProjection,
      rootMetadataDocumentId: organizationMetadataContainer.metadataDocumentId,
    });
  const initialOrganizationMetadataContainer =
    await createProvisionedMetadataContainerFixture({
      ...documentAuthor,
      container: organizationMetadataContainer.request,
      containerProjection: organizationMetadataContainerProjection,
      metadataDocument: organizationMetadataContainerDocument,
      documentId: organizationMetadataContainer.metadataDocumentId,
      fixtureLabel: "organization-metadata-container",
      initialName: "Organization Metadata",
      systemSlot: await deriveOrganizationMetadataContainerSystemSlot(
        input.organizationId,
      ),
    });
  const organizationProfileDocument = input.organizationProfileDocumentId
    ? await createRootMetadataDocumentRequest({
        ...documentAuthor,
        containerKey: organizationMetadataContainer.containerKey,
        containerProjection: organizationMetadataContainerProjection,
        rootMetadataDocumentId: input.organizationProfileDocumentId,
      })
    : undefined;
  const initialOrganizationProfileDocument =
    await createOptionalProvisionedDocumentFixture({
      ...documentAuthor,
      containerProjection: organizationMetadataContainerProjection,
      document: organizationProfileDocument,
      documentId: input.organizationProfileDocumentId,
      fixtureLabel: "organization-profile",
      initialName: "Personal Org",
    });

  return {
    ...(initialRosterProfileContainer ? { initialRosterProfileContainer } : {}),
    ...(initialRosterProfileDocument ? { initialRosterProfileDocument } : {}),
    initialOrganizationMetadataContainer,
    ...(initialOrganizationProfileDocument
      ? { initialOrganizationProfileDocument }
      : {}),
    initialRootContainer: rootContainer.request,
    initialRootMetadataDocument,
    ...(trashSystemContainer
      ? { initialSystemContainers: [trashSystemContainer] }
      : {}),
    rootMetadataDocumentId,
  };
}
