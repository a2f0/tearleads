import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import { currentDocumentLinkRows } from "../../../test/helpers/documents/currentDocumentLinks";
import { buildDocumentLinkRequest } from "../../../test/helpers/documents/documentLinkMutation";
import { postDocumentPurge } from "../../../test/helpers/documents/documentPurge";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  createOrganizationWithMember,
  insertRosterProfileContainer,
  loadRosterProfileDocumentId,
  putRosterProfile,
  stampRosterProfileContainer,
} from "../../../test/helpers/organizations/organizationRosterProfile";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

/**
 * A bind of a document to the member's roster entry: who signed the document,
 * who sends the bind, and whether the document sits in the roster container.
 */
interface MemberBindingCase {
  readonly name: string;
  readonly signer: "actor" | "member";
  readonly requester: "actor" | "member";
  readonly inRosterContainer: boolean;
  readonly status: 200 | 400;
  readonly error?: string;
}

const memberBindingCases: readonly MemberBindingCase[] = [
  {
    name: "self bindings reject an owned document outside the roster container",
    signer: "member",
    requester: "member",
    inRosterContainer: false,
    status: 400,
    error:
      "Profile document is not in this organization's roster profile container",
  },
  {
    name: "members can bind their own roster profile document",
    signer: "member",
    requester: "member",
    inRosterContainer: true,
    status: 200,
  },
  {
    name: "admin bindings reject a document outside the roster container",
    signer: "actor",
    requester: "actor",
    inRosterContainer: false,
    status: 400,
  },
  {
    name: "admins can bind their roster document to another member",
    signer: "actor",
    requester: "actor",
    inRosterContainer: true,
    status: 200,
  },
  {
    name: "members cannot bind another user's roster profile document",
    signer: "actor",
    requester: "member",
    inRosterContainer: true,
    status: 400,
  },
];

for (const bindingCase of memberBindingCases) {
  test(bindingCase.name, async () => {
    const { actor, member, organizationId } =
      await createOrganizationWithMember();
    const users = { actor, member };
    const containerId = bindingCase.inRosterContainer
      ? await insertRosterProfileContainer({ organizationId })
      : actor.rootContainerId;
    const profile = await createCurrentDocumentProjection({
      containerIds: [containerId],
      createdByFingerprint: users[bindingCase.signer].fingerprint,
      organizationId,
    });

    const response = await putRosterProfile({
      organizationId,
      profileDocumentId: profile.id,
      token: users[bindingCase.requester].token,
      userId: member.userId,
    });

    expect(response.status).toBe(bindingCase.status);
    if (bindingCase.error !== undefined) {
      expect(await response.json()).toEqual({ error: bindingCase.error });
    }
    expect(
      await loadRosterProfileDocumentId({
        organizationId,
        userId: member.userId,
      }),
    ).toBe(bindingCase.status === 200 ? profile.id : null);
  });
}

/** Stamps the actor's signed root as the roster container and binds a document there. */
async function bindSignedRosterProfile() {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const root = await bootstrapRoot(actor);
  await stampRosterProfileContainer({
    containerId: root.kekState.containerId,
    organizationId,
  });
  const profile = await createDocument({ owner: actor, root });
  const bindResponse = await putRosterProfile({
    organizationId,
    profileDocumentId: profile.id,
    token: actor.token,
    userId: actor.userId,
  });
  expect(bindResponse.status).toBe(200);
  return { actor, organizationId, profile, root };
}

test("a bound roster profile document cannot be purged", async () => {
  const { actor, organizationId, profile, root } =
    await bindSignedRosterProfile();

  const purgeResponse = await postDocumentPurge({
    documentId: profile.id,
    documentManifestHash: profile.manifestHash,
    owner: actor,
    root,
  });

  expect(purgeResponse.status).toBe(409);
  expect(await purgeResponse.json()).toEqual({
    error: "Bound roster profile documents cannot be purged",
  });
  expect(
    await loadRosterProfileDocumentId({ organizationId, userId: actor.userId }),
  ).toBe(profile.id);
});

test("a multiply linked document cannot become a roster profile", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const root = await bootstrapRoot(actor);
  const rosterContainer = await createChildContainer({
    parent: root,
    signer: actor,
  });
  await stampRosterProfileContainer({
    containerId: rosterContainer.containerId,
    organizationId,
  });
  const createdDocument = await createDocument({ owner: actor, root });
  const linkResponse = await postJson({
    path: `/documents/${createdDocument.id}/link`,
    request: await buildDocumentLinkRequest({
      child: rosterContainer,
      createdDocument,
      owner: actor,
      root,
    }),
    token: actor.token,
  });
  expect(linkResponse.status).toBe(200);

  const bindResponse = await putRosterProfile({
    organizationId,
    profileDocumentId: createdDocument.id,
    token: actor.token,
    userId: actor.userId,
  });
  expect(bindResponse.status).toBe(400);
  expect(
    await loadRosterProfileDocumentId({ organizationId, userId: actor.userId }),
  ).toBeNull();
});

test("a bound roster profile cannot gain another container link", async () => {
  const {
    actor,
    profile: createdDocument,
    root,
  } = await bindSignedRosterProfile();

  const secondContainer = await createChildContainer({
    parent: root,
    signer: actor,
  });
  const linkResponse = await postJson({
    path: `/documents/${createdDocument.id}/link`,
    request: await buildDocumentLinkRequest({
      child: secondContainer,
      createdDocument,
      owner: actor,
      root,
    }),
    token: actor.token,
  });

  expect(linkResponse.status).toBe(409);
  expect(await linkResponse.json()).toEqual({
    error:
      "Bound roster profile documents must remain exclusively in the roster profile container",
  });
  const links = await currentDocumentLinkRows(createdDocument.id);
  expect(links.map((link) => link.containerId)).toEqual([
    root.kekState.containerId,
  ]);
});
