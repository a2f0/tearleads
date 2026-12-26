import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { db } from "@tearleads/api-shared/postgres";
import { documentContentWriteHeaders } from "@tearleads/api-shared/schema";
import { inArray } from "drizzle-orm";
import invariant from "invariant";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import {
  createDocumentViaRoute,
  createReadOnlySyncRequest,
  postSignedSyncUpdate,
} from "../../../../test/helpers/documentWorkflows/syncMutationFixtures";
import { listDocumentUpdateResponseByteFloors } from "../../../documents/documentUpdateByteFloors";

test("served sync entries carry at least their byte floors plus only fixed-size fields", async () => {
  const { created, owner, root } = await createDocumentViaRoute();
  for (let index = 0; index < 3; index += 1) {
    await postSignedSyncUpdate({ created, owner, root });
  }

  const pull = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    createReadOnlySyncRequest(created),
  );
  expect(pull.status).toBe(200);
  const entries: unknown = Reflect.get(await pull.json(), "updates");
  invariant(Array.isArray(entries), "expected served updates");
  const floors = await listDocumentUpdateResponseByteFloors(
    db,
    entries.map((entry) => String(Reflect.get(entry, "id"))),
  );
  // A floor bounds what a page loads, which includes a target set the
  // response omits because the client holds it; restore it before measuring.
  const storedTargets = new Map(
    (
      await db
        .select({
          id: documentContentWriteHeaders.updateId,
          targets: documentContentWriteHeaders.authorizationTargets,
        })
        .from(documentContentWriteHeaders)
        .where(
          inArray(
            documentContentWriteHeaders.updateId,
            entries.map((entry) => String(Reflect.get(entry, "id"))),
          ),
        )
    ).map((row) => [row.id, row.targets]),
  );
  const slack = entries.map((entry) => {
    const id = String(Reflect.get(entry, "id"));
    const floor = floors.get(id);
    invariant(floor !== undefined, "expected a floor for every served update");
    const loaded =
      "authorizationTargets" in entry
        ? entry
        : { ...entry, authorizationTargets: storedTargets.get(id) };
    return Buffer.byteLength(JSON.stringify(loaded), "utf8") - floor;
  });
  expect(slack.length).toBeGreaterThanOrEqual(3);
  // What a floor leaves out is keys, ids, epochs, and timestamps: measured as
  // 312 bytes for an entry.
  for (const bytes of slack) {
    expect(bytes).toBeGreaterThanOrEqual(0);
    expect(bytes).toBeLessThan(640);
  }
}, 30_000);
