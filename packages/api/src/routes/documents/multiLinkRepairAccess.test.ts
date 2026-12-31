import { expect, test } from "bun:test";
import { createOwnedTree } from "../../../test/helpers/containers/ownedContainerTree";
import {
  rekeyPureApiContainer,
  sharePureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import {
  createPureApiDocument,
  linkPureApiDocument,
  syncPureApiDocument,
} from "../../../test/helpers/documents/pureApiDocumentOps";

for (const accessLevel of ["write", "read"] as const) {
  test(`a ${accessLevel} member handles repair of a read-only linked target`, async () => {
    const tree = await createOwnedTree(1);
    const [writer] = tree.members;
    if (!writer) throw new Error("Expected writer");
    try {
      const writable = await tree.createChild(tree.rootId);
      const otherParent = await tree.createChild(tree.rootId);
      const readable = await tree.createChild(otherParent);
      const created = await createPureApiDocument({
        containerId: writable,
        owner: tree.owner,
      });
      await linkPureApiDocument({
        documentId: created.documentId,
        owner: tree.owner,
        targetContainerId: readable,
      });
      await sharePureApiContainer({
        accessLevel,
        containerId: writable,
        recipient: writer,
        signer: tree.owner,
      });
      await sharePureApiContainer({
        accessLevel: "read",
        containerId: readable,
        recipient: writer,
        signer: tree.owner,
      });
      // Rotating `otherParent` above the multi-linked container `readable` must
      // carry `readable`'s rekey atomically (#3588 B1), so `readable` is never
      // left stale below `otherParent`. A writer with write access through the
      // other link can therefore commit immediately without waiting on another
      // member to repair `readable`; a read-only member is still refused.
      const rotated = await rekeyPureApiContainer(tree.owner, otherParent);
      expect(
        rotated?.containerRekeys?.map((rekey) => rekey.containerId),
      ).toEqual([readable]);
      const written = await syncPureApiDocument({
        documentId: created.documentId,
        writer,
      });
      if (accessLevel === "write") {
        expect(written.status, JSON.stringify(written.body)).toBe(200);
      } else {
        expect(written.status).toBe(403);
      }
    } finally {
      tree.close();
    }
  }, 180_000);
}
