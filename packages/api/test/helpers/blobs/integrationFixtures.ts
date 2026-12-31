import { expect } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { routeApp } from "../../../src/routeApp";
import { sha256Hex } from "../../../src/utils/sha256";
import { authenticate } from "../authenticate";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../keyingWriterProjectionKit";
import { addOrganizationMember } from "../organizations/organizationMembership";
import { registerUser } from "../registerUser";

export async function bootstrapOrganizationUsers(
  memberCount: number,
  options: { readonly authenticateMembers?: boolean } = {},
) {
  const owner = createTestUser();
  const members = Array.from({ length: memberCount }, () => createTestUser());
  await registerUser(owner);
  await authenticate(owner);
  for (const member of members) {
    await registerUser(member);
    if (options.authenticateMembers) {
      await authenticate(member);
    }
  }
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  for (const member of members) {
    await addOrganizationMember({ actor: owner, member, organizationId });
  }
  return { members, organizationId, owner, root };
}

export async function withRouteApiClients<T>(
  users: readonly TestUser[],
  work: (clients: readonly ApiClient[]) => Promise<T>,
): Promise<T> {
  const server = Bun.serve({
    fetch: (request) => routeApp.fetch(request),
    hostname: "127.0.0.1",
    port: 0,
  });
  const clients = users.map((user) => {
    const client = new ApiClient(server.url.origin);
    client.setAuthToken(user.token);
    return client;
  });
  try {
    return await work(clients);
  } finally {
    await server.stop(true);
  }
}

export async function expectDownloadedBlobSha256(
  apiClient: ApiClient,
  blobId: string,
  expectedSha256: string,
): Promise<void> {
  const downloaded = await apiClient.getBlobBytes(blobId);
  if (!downloaded) {
    throw new Error("Expected encrypted blob bytes");
  }
  const bytes = new Uint8Array(
    await new Response(downloaded.encryptedBytes).arrayBuffer(),
  );
  expect(sha256Hex(bytes)).toBe(expectedSha256);
}

export async function loadProjectionAndFirstAttachment(
  apiClient: ApiClient,
  documentId: string,
) {
  apiClient.clearWriterProjectionCaches();
  const projection = await apiClient.getDocumentWriterProjection(documentId);
  const listed = await apiClient.listDocumentAttachments(documentId);
  const binding = listed?.attachments[0];
  if (!projection || !binding) {
    throw new Error("Expected document projection and attachment");
  }
  return { binding, projection };
}
