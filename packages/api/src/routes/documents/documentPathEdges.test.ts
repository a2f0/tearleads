import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import {
  expectDocumentRowAbsent,
  postContainerRoute,
  postDocumentCreate,
} from "../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  createDocumentRequest,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import {
  assertCurrentContainerPathRefGroups,
  assertCurrentContainerPathRefs,
} from "../../workflows/documents/mutations/shared/verification";

test("current references cannot borrow a sibling's write grant to create a document", async () => {
  const { owner, root } = await registeredRoot();
  const writer = await registeredUser();
  const donor = await createChildContainer({ parent: root, signer: owner });
  const victim = await createChildContainer({ parent: root, signer: owner });
  const grant = await buildContainerGrantRequest({
    accessLevel: "write",
    parentKekState: root.kekState,
    previous: donor.accessManifest,
    previousContainerPath: [root.bundle, donor.accessManifest],
    previousKekState: await kekStateFromContainerResponse(donor),
    recipient: writer,
    signer: owner,
  });
  const granted = await postContainerRoute(
    owner.token,
    donor.containerId,
    "share",
    grant,
  );
  expect(granted.status, await granted.clone().text()).toBe(200);
  const donorHead = await withStoredContainerMutation(await granted.json());
  const documentId = crypto.randomUUID();
  const request = await createDocumentRequest({
    owner: writer,
    documentId,
    root: {
      ...root,
      bundle: victim.accessManifest,
      kekState: await kekStateFromContainerResponse(victim),
    },
    // Every head is current and signed. The writer has authority only in the
    // donor sibling, which is not an ancestor of the target victim.
    containerPath: [
      root.bundle,
      donorHead.accessManifest,
      victim.accessManifest,
    ],
  });
  const created = await postDocumentCreate(writer.token, request);
  expect(created.status, await created.clone().text()).toBe(409);
  expect(await created.text()).toContain(
    "does not match container parent edges",
  );
  await expectDocumentRowAbsent(documentId);

  const victimRef = {
    containerId: victim.containerId,
    manifestHash: victim.accessManifest.manifestHash,
  };
  for (const resolve of [
    () => assertCurrentContainerPathRefs(db, [victimRef], "target"),
    () => assertCurrentContainerPathRefGroups(db, [[victimRef]], "authorizing"),
  ])
    await expect(resolve()).rejects.toThrow(
      "does not start at a root container",
    );
  if (!request.targetContainerPathRefs) throw new Error("Expected target refs");
  await expect(
    assertCurrentContainerPathRefGroups(
      db,
      [request.targetContainerPathRefs],
      "authorizing",
    ),
  ).rejects.toThrow("does not match container parent edges");
});
